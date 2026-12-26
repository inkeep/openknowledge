import { Document } from '@hocuspocus/server';
import { describe, expect, test } from 'vitest';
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

describe('applyAgentMarkdownWrite(replace) — CRDT-level convergence', () => {
  test('single-writer convergence: peer fully synced before replace, converged Y.Text equals agent payload', () => {
    const server = new Document('doc.md');
    server.transact(() => {
      applyAgentMarkdownWrite(
        server,
        '# Initial\n\nInitial body.\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, AGENT_WRITE_ORIGIN);

    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(server));
    expect(peer.getText('source').toString()).toBe('# Initial\n\nInitial body.\n');

    const payload = '# Replaced\n\nCompletely new body content.\n';
    server.transact(() => {
      applyAgentMarkdownWrite(
        server,
        payload,
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, AGENT_WRITE_ORIGIN);

    expect(server.getText('source').toString()).toBe(payload);

    exchangeUpdates(server, peer);
    expect(server.getText('source').toString()).toBe(payload);
    expect(peer.getText('source').toString()).toBe(payload);
  });

  test('concurrent peer typing during replace: agent payload survives as a contiguous substring (atomic primitive shape)', () => {
    const server = new Document('doc.md');
    const peer = new Y.Doc();

    const initial = '# Original\n\nOriginal body that the peer cares about.\n';
    server.transact(() => {
      applyAgentMarkdownWrite(
        server,
        initial,
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, AGENT_WRITE_ORIGIN);
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(server));
    expect(peer.getText('source').toString()).toBe(initial);

    const peerInsertOffset = initial.length - 1;
    const peerText = ' PEER_TYPING';
    for (let i = 0; i < peerText.length; i++) {
      peer.getText('source').insert(peerInsertOffset + i, peerText.charAt(i));
    }
    expect(peer.getText('source').toString()).toContain('PEER_TYPING');
    expect(server.getText('source').toString()).toBe(initial);

    const agentPayload = '# Replaced By Agent\n\nAll original content should be gone.\n';
    server.transact(() => {
      applyAgentMarkdownWrite(
        server,
        agentPayload,
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, AGENT_WRITE_ORIGIN);
    expect(server.getText('source').toString()).toBe(agentPayload);

    exchangeUpdates(server, peer);

    const serverFinal = server.getText('source').toString();
    const peerFinal = peer.getText('source').toString();

    expect(serverFinal).toBe(peerFinal);

    expect(serverFinal).toContain(agentPayload);
  });
});
