import { Document } from '@hocuspocus/server';
import { assert, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { AGENT_WRITE_ORIGIN, applyAgentMarkdownWrite } from './agent-sessions.ts';

function exchangeUpdates(a: Y.Doc, b: Y.Doc): void {
  const aState = Y.encodeStateVector(a);
  const bState = Y.encodeStateVector(b);
  const aDiff = Y.encodeStateAsUpdate(a, bState);
  const bDiff = Y.encodeStateAsUpdate(b, aState);
  Y.applyUpdate(b, aDiff);
  Y.applyUpdate(a, bDiff);
}

function patchBody(current: string, find: string, replace: string): string {
  const pos = current.indexOf(find);
  if (pos === -1) throw new Error(`find not present: ${find}`);
  return current.slice(0, pos) + replace + current.slice(pos + find.length);
}

const INITIAL = '# Doc\n\nIntro with the OLDWORD token.\n\nSecond para the peer cares about.\n';

describe('applyAgentMarkdownWrite(patch) — CRDT-level convergence (edit_document item-preservation)', () => {
  test('single-writer convergence: peer synced before patch, converged Y.Text equals patched body', () => {
    const server = new Document('doc.md');
    server.transact(() => {
      applyAgentMarkdownWrite(
        server,
        INITIAL,
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, AGENT_WRITE_ORIGIN);

    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(server));
    expect(peer.getText('source').toString()).toBe(INITIAL);

    const patched = patchBody(INITIAL, 'OLDWORD', 'NEWWORD');
    server.transact(() => {
      applyAgentMarkdownWrite(server, patched, 'patch', undefined, undefined, undefined, undefined);
    }, AGENT_WRITE_ORIGIN);
    expect(server.getText('source').toString()).toBe(patched);

    exchangeUpdates(server, peer);
    expect(server.getText('source').toString()).toBe(patched);
    expect(peer.getText('source').toString()).toBe(patched);
  });

  test('concurrent peer edit outside the patched span survives item-preserved (woven in place)', () => {
    const server = new Document('doc.md');
    const peer = new Y.Doc();

    server.transact(() => {
      applyAgentMarkdownWrite(
        server,
        INITIAL,
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, AGENT_WRITE_ORIGIN);
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(server));
    expect(peer.getText('source').toString()).toBe(INITIAL);

    const peerMarker = 'PEER_TYPING ';
    const peerInsertOffset = INITIAL.indexOf('cares about');
    for (let i = 0; i < peerMarker.length; i++) {
      peer.getText('source').insert(peerInsertOffset + i, peerMarker.charAt(i));
    }
    expect(peer.getText('source').toString()).toContain('peer PEER_TYPING cares about');
    expect(server.getText('source').toString()).toBe(INITIAL);

    const patched = patchBody(INITIAL, 'OLDWORD', 'NEWWORD');
    server.transact(() => {
      applyAgentMarkdownWrite(server, patched, 'patch', undefined, undefined, undefined, undefined);
    }, AGENT_WRITE_ORIGIN);
    expect(server.getText('source').toString()).toBe(patched);

    exchangeUpdates(server, peer);
    const serverFinal = server.getText('source').toString();
    const peerFinal = peer.getText('source').toString();

    expect(serverFinal).toBe(peerFinal);
    expect(serverFinal).toContain('NEWWORD');
    expect(serverFinal).not.toContain('OLDWORD');
    expect(serverFinal).toContain('PEER_TYPING');
    expect(serverFinal).toContain('peer PEER_TYPING cares about');
  });

  test.each([
    ['changes another line', 'patch', patchBody(INITIAL, 'OLDWORD', 'NEWWORD'), 'NEWWORD'],
    ['adds a line', 'append', 'Added by the agent.\n', 'Added by the agent.'],
  ] as const)(
    'what a peer is typing in the visual editor, its last space included, stays when an agent %s',
    (_what, position, markdown, written) => {
      const server = new Document('doc.md');
      const peer = new Y.Doc();
      server.transact(() => {
        applyAgentMarkdownWrite(
          server,
          INITIAL,
          'replace',
          undefined,
          undefined,
          undefined,
          undefined,
        );
      }, AGENT_WRITE_ORIGIN);
      exchangeUpdates(server, peer);
      const typingIn = () => {
        const paragraph = peer.getXmlFragment('default').get(2);
        const text = paragraph instanceof Y.XmlElement ? paragraph.get(0) : undefined;
        assert(text instanceof Y.XmlText);
        return text;
      };
      typingIn().insert(typingIn().length, ' ');
      exchangeUpdates(server, peer);

      server.transact(() => {
        applyAgentMarkdownWrite(
          server,
          markdown,
          position,
          undefined,
          undefined,
          undefined,
          undefined,
        );
      }, AGENT_WRITE_ORIGIN);
      typingIn().insert(typingIn().length, 'and more');
      exchangeUpdates(server, peer);

      for (const doc of [server, peer]) {
        const page = doc.getXmlFragment('default').toString();
        expect(page).toContain('Second para the peer cares about. and more');
        expect(page).toContain(written);
      }
    },
  );
});
