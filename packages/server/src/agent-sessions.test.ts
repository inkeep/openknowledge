import assert from 'node:assert/strict';
import { Document } from '@hocuspocus/server';
import { MarkdownManager, sharedExtensions, stripFrontmatter } from '@inkeep/openknowledge-core';
import { bindFrontmatterDoc } from '@inkeep/openknowledge-core/bridge';
import { ACTIVITY_TTL_MS } from '@inkeep/openknowledge-core/constants/activity';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  DataPointType,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { getSchema } from '@tiptap/core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { sessionWriterId } from './agent-id.ts';
import {
  type AgentDirectConnection,
  AgentSessionCapacityError,
  AgentSessionManager,
  applyAgentMarkdownWrite,
  applyAgentUndo,
  CONCURRENT_REPLACE_WINDOW_MS,
  DocumentClosingError,
} from './agent-sessions.ts';
import { composeAndWriteRawBody } from './bridge-intake.ts';
import { ConcurrentOverwriteRefusedError } from './concurrent-overwrite-refused-error.ts';
import { __resetFrontmatterTelemetryForTests } from './frontmatter-telemetry.ts';
import { setupServerObservers } from './server-observers.ts';
import { flashAgentWrite } from './storage/agent-write-flash.ts';
import { parseDocId } from './storage/doc-id.ts';

function createMockHocuspocus() {
  const openedDocs: string[] = [];
  const ydocs = new Map<string, Y.Doc>();
  const awarenessCalls: Array<{ method: string; args: unknown[] }> = [];

  function makeDC(documentPath: string): AgentDirectConnection {
    let ydoc = ydocs.get(documentPath);
    if (!ydoc) {
      ydoc = new Y.Doc();
      ydocs.set(documentPath, ydoc);
    }
    const awareness = {
      setLocalState(...args: unknown[]) {
        awarenessCalls.push({ method: 'setLocalState', args });
      },
      setLocalStateField(...args: unknown[]) {
        awarenessCalls.push({ method: 'setLocalStateField', args });
      },
    };
    const doc = {
      name: documentPath,
      awareness,
      getText: (name: string) => ydoc.getText(name),
      getMap: (name: string) => ydoc.getMap(name),
      getXmlFragment: (name: string) => ydoc.getXmlFragment(name),
      transact: (fn: () => void, origin?: unknown) => ydoc.transact(fn, origin),
      on: ydoc.on.bind(ydoc),
      off: ydoc.off.bind(ydoc),
    } as unknown as Document;
    return {
      document: doc,
      disconnect: async () => {},
      transact: () => {},
    } as unknown as AgentDirectConnection;
  }

  return {
    openedDocs,
    awarenessCalls,
    openDirectConnection: async (documentPath: string): Promise<AgentDirectConnection> => {
      openedDocs.push(documentPath);
      return makeDC(documentPath);
    },
  };
}

let mockHocuspocus: ReturnType<typeof createMockHocuspocus>;
let manager: AgentSessionManager;

beforeEach(() => {
  mockHocuspocus = createMockHocuspocus();
  manager = new AgentSessionManager(mockHocuspocus as never);
});

afterEach(async () => {
  vi.useRealTimers();
  await manager.closeAll();
});

describe('getSession — composite key (documentPath + agentId)', () => {
  test('rechecks scope admission before returning cached sessions and burst reads', async () => {
    let admitted = true;
    manager = new AgentSessionManager(mockHocuspocus as never, {
      assertDocumentScope: () => {
        if (!admitted) throw new Error('Scope no longer admitted');
      },
    });
    await manager.getSession('doc.md', 'agent-alice');
    expect(manager.getLiveSession('doc.md', 'agent-alice')).toBeDefined();
    admitted = false;
    await expect(manager.getSession('doc.md', 'agent-alice')).rejects.toThrow(
      'Scope no longer admitted',
    );
    expect(() => manager.getLiveSession('doc.md', 'agent-alice')).toThrow(
      'Scope no longer admitted',
    );
    expect(mockHocuspocus.openedDocs).toEqual(['doc.md']);
  });

  test('refuses a new or cached session while its document is closing', async () => {
    await manager.getSession('cached.md', 'agent-alice');
    const release = manager.holdClosingDocuments(['cached.md', 'fresh.md']);
    try {
      await expect(manager.getSession('cached.md', 'agent-alice')).rejects.toBeInstanceOf(
        DocumentClosingError,
      );
      await expect(manager.getSession('fresh.md', 'agent-alice')).rejects.toBeInstanceOf(
        DocumentClosingError,
      );
      expect(mockHocuspocus.openedDocs).toEqual(['cached.md']);
    } finally {
      release();
    }
  });

  test('creates a session on first call', async () => {
    await manager.getSession('doc.md', 'agent-alice');
    expect(manager.hasSession('doc.md', 'agent-alice')).toBe(true);
  });

  test('returns the same DC on repeated calls (idempotent)', async () => {
    const dc1 = await manager.getSession('doc.md', 'agent-alice');
    const dc2 = await manager.getSession('doc.md', 'agent-alice');
    expect(dc1).toBe(dc2);
    expect(mockHocuspocus.openedDocs.filter((d) => d === 'doc.md')).toHaveLength(1);
  });

  test('creates separate sessions for different agents on the same doc', async () => {
    const dc1 = await manager.getSession('doc.md', 'agent-alice');
    const dc2 = await manager.getSession('doc.md', 'agent-bob');
    expect(dc1).not.toBe(dc2);
    expect(manager.hasSession('doc.md', 'agent-alice')).toBe(true);
    expect(manager.hasSession('doc.md', 'agent-bob')).toBe(true);
  });

  test('creates separate sessions for the same agent on different docs', async () => {
    await manager.getSession('doc-a.md', 'agent-alice');
    await manager.getSession('doc-b.md', 'agent-alice');
    expect(manager.hasSession('doc-a.md', 'agent-alice')).toBe(true);
    expect(manager.hasSession('doc-b.md', 'agent-alice')).toBe(true);
  });

  test('default agentId is claude-1', async () => {
    await manager.getSession('doc.md');
    expect(manager.hasSession('doc.md', 'claude-1')).toBe(true);
  });

  test('does not touch per-doc awareness (presence lives on __system__ via AgentPresenceBroadcaster)', async () => {
    await manager.getSession('doc.md', 'agent-alice', {
      displayName: 'Alice',
      colorSeed: 'seed',
      clientName: 'claude-code',
    });
    await manager.closeSession('doc.md', 'agent-alice');
    expect(mockHocuspocus.awarenessCalls).toEqual([]);
  });

  test('rejects reserved system doc names with a thrown error (D49)', async () => {
    await expect(manager.getSession('__system__', 'agent-alice')).rejects.toThrow(/reserved doc/i);
  });

  test('throws AgentSessionCapacityError once total live sessions hit the cap (DoS bound)', async () => {
    const capped = new AgentSessionManager(mockHocuspocus as never, { maxSessions: 3 });
    await capped.getSession('doc.md', 'agent-1');
    await capped.getSession('doc.md', 'agent-2');
    await capped.getSession('doc.md', 'agent-3');

    await expect(capped.getSession('doc.md', 'agent-4')).rejects.toBeInstanceOf(
      AgentSessionCapacityError,
    );

    const reused = await capped.getSession('doc.md', 'agent-2');
    expect(reused).toBeDefined();

    await capped.closeSession('doc.md', 'agent-1');
    const replacement = await capped.getSession('doc.md', 'agent-4');
    expect(replacement).toBeDefined();
    await capped.closeAll();
  });
});

describe('sessions an avatar key links to', () => {
  test('an avatar key finds the sessions written under it, keeping its 16 most recent', async () => {
    for (let index = 0; index < 20; index += 1) {
      await manager.getSession('doc.md', `agent-mcp-run-${index}`);
      manager.linkPresence('agent-writer-shared', `agent-mcp-run-${index}`);
    }

    const linked = [...manager.sessionsForConnection('agent-writer-shared')].map(
      (session) => session.agentId,
    );

    expect(linked.toSorted()).toEqual(
      Array.from({ length: 16 }, (_, index) => `agent-mcp-run-${index + 4}`).toSorted(),
    );
  });

  test('a session that keeps writing stays linked while newer sessions push older ones out', async () => {
    await manager.getSession('doc.md', 'agent-long-lived');
    for (let index = 0; index < 16; index += 1) {
      manager.linkPresence('agent-writer-shared', 'agent-long-lived');
      await manager.getSession('doc.md', `agent-mcp-run-${index}`);
      manager.linkPresence('agent-writer-shared', `agent-mcp-run-${index}`);
    }

    const linked = [...manager.sessionsForConnection('agent-writer-shared')].map(
      (session) => session.agentId,
    );

    expect(linked).toContain('agent-long-lived');
    expect(linked).toHaveLength(16);
  });
});

describe('closeSession', () => {
  test('a page only notifies still-open undo managers when destroyed', async () => {
    const active = await manager.getSession('doc.md', 'agent-alice');
    const document = active.um.doc;
    const destroyActive = vi.spyOn(active.um, 'destroy');
    const listeners = () => document._observers.get('destroy')?.size ?? 0;
    const initial = listeners();
    for (let i = 0; i < 3; i++) {
      const session = await manager.getSession('doc.md', 'agent-bob');
      const destroy = vi.spyOn(session.um, 'destroy');
      expect(listeners()).toBe(initial + 1);
      await manager.closeSession('doc.md', 'agent-bob');
      expect(destroy).toHaveBeenCalledOnce();
      expect(listeners()).toBe(initial);
    }

    expect(destroyActive).not.toHaveBeenCalled();
    document.destroy();
    expect(destroyActive).toHaveBeenCalledOnce();
  });

  test('removes only the targeted (documentPath, agentId) session', async () => {
    await manager.getSession('doc.md', 'agent-alice');
    await manager.getSession('doc.md', 'agent-bob');
    await manager.closeSession('doc.md', 'agent-alice');
    expect(manager.hasSession('doc.md', 'agent-alice')).toBe(false);
    expect(manager.hasSession('doc.md', 'agent-bob')).toBe(true);
  });

  test('is a no-op for non-existent sessions', async () => {
    await expect(manager.closeSession('doc.md', 'agent-nobody')).resolves.toBeUndefined();
  });

  test('always deletes the session entry, even when disconnect throws', async () => {
    await manager.getSession('doc.md', 'agent-throws');
    expect(manager.hasSession('doc.md', 'agent-throws')).toBe(true);

    // biome-ignore lint/suspicious/noExplicitAny: test reaches into internal map for failure injection
    const session = (manager as any).sessions.get(
      // biome-ignore lint/suspicious/noExplicitAny: test reaches into internal map for failure injection
      (manager as any).sessionKey('doc.md', 'agent-throws'),
    );
    expect(session).toBeDefined();
    session.dc.disconnect = async () => {
      throw new Error('SIMULATED: Y.js observers in inconsistent state');
    };

    await expect(manager.closeSession('doc.md', 'agent-throws')).resolves.toBeUndefined();
    expect(manager.hasSession('doc.md', 'agent-throws')).toBe(false);
  });
});

describe('closeAllForDoc', () => {
  test('closes all agents for a document, leaving others intact', async () => {
    await manager.getSession('doc-a.md', 'agent-alice');
    await manager.getSession('doc-a.md', 'agent-bob');
    await manager.getSession('doc-b.md', 'agent-alice');

    await manager.closeAllForDoc('doc-a.md');

    expect(manager.hasSession('doc-a.md', 'agent-alice')).toBe(false);
    expect(manager.hasSession('doc-a.md', 'agent-bob')).toBe(false);
    expect(manager.hasSession('doc-b.md', 'agent-alice')).toBe(true);
  });

  test('is a no-op when no sessions exist for doc', async () => {
    await expect(manager.closeAllForDoc('nonexistent.md')).resolves.toBeUndefined();
  });
});

describe('whenAttachable', () => {
  function residentRig() {
    const documents = new Map<string, Document>();
    const retired = new Set<Document>();
    const sessions = new AgentSessionManager({ documents } as never, {
      admitsDocument: (candidate) => !retired.has(candidate),
    });
    return { documents, retired, sessions };
  }

  function track(waiting: Promise<boolean>) {
    const outcome: { answer?: boolean } = {};
    void waiting.then((attachable) => {
      outcome.answer = attachable;
    });
    return outcome;
  }

  test('answers once the last closing hold on the name is released, without the bound elapsing', async () => {
    vi.useFakeTimers();
    const { sessions } = residentRig();
    const first = sessions.holdClosingDocuments(['a']);
    const second = sessions.holdClosingDocuments(['a']);
    const outcome = track(sessions.whenAttachable('a', 1_000));

    first();
    sessions.documentUnloaded('b');
    await vi.advanceTimersByTimeAsync(999);
    expect(outcome.answer).toBeUndefined();

    second();
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome.answer).toBe(true);
  });

  test('answers once a refused resident under the name reports its unload, without the bound elapsing', async () => {
    vi.useFakeTimers();
    const { documents, retired, sessions } = residentRig();
    const resident = new Document('a');
    documents.set('a', resident);
    retired.add(resident);
    try {
      const outcome = track(sessions.whenAttachable('a', 1_000));

      sessions.documentUnloaded('a');
      await vi.advanceTimersByTimeAsync(999);
      expect(outcome.answer).toBeUndefined();

      documents.delete('a');
      sessions.documentUnloaded('a');
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome.answer).toBe(true);
    } finally {
      resident.destroy();
    }
  });

  test('refuses when the bound runs out before the name stops closing', async () => {
    vi.useFakeTimers();
    const { sessions } = residentRig();
    const release = sessions.holdClosingDocuments(['a']);
    const outcome = track(sessions.whenAttachable('a', 1_000));

    await vi.advanceTimersByTimeAsync(1_000);
    expect(outcome.answer).toBe(false);
    release();
  });
});

describe('sessions bound to an exact document', () => {
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  function exactHocuspocus(attached: () => Document) {
    const disconnected: Array<{ document: Document; agent: string }> = [];
    const gates = new Map<string, PromiseWithResolvers<void>>();
    const opening = { held: undefined as PromiseWithResolvers<void> | undefined };
    const reached = Promise.withResolvers<void>();
    const hocuspocus = {
      async openDirectConnection(_documentPath: string, context: { session_id: string }) {
        const document = attached();
        if (opening.held) {
          reached.resolve();
          await opening.held.promise;
        }
        return {
          document,
          disconnect: async () => {
            await gates.get(context.session_id)?.promise;
            disconnected.push({ document, agent: context.session_id });
          },
        };
      },
    };
    return { hocuspocus, disconnected, gates, opening, reached: reached.promise };
  }

  test('two callers joining a session whose creation finishes after its document was retired are both refused and it is disconnected once', async () => {
    const document = new Document('a');
    const retired = new Set<Document>();
    const rig = exactHocuspocus(() => document);
    const held = Promise.withResolvers<void>();
    rig.opening.held = held;
    const destroyed = vi.spyOn(Y.UndoManager.prototype, 'destroy');
    const sessions = new AgentSessionManager(rig.hocuspocus as never, {
      admitsDocument: (candidate) => !retired.has(candidate),
    });
    try {
      const creating = sessions.getSession('a', 'agent-racing').catch((error: unknown) => error);
      await rig.reached;
      const joining = sessions.getSession('a', 'agent-racing').catch((error: unknown) => error);
      retired.add(document);
      held.resolve();
      const [created, joined] = await Promise.all([creating, joining]);

      expect(created).toBeInstanceOf(DocumentClosingError);
      expect(joined).toBe(created);
      expect(rig.disconnected).toEqual([{ document, agent: 'racing' }]);
      expect(destroyed).toHaveBeenCalledTimes(1);
      expect(sessions.hasSession('a', 'agent-racing')).toBe(false);
      expect(sessions.liveSessionCount).toBe(0);
    } finally {
      held.resolve();
      destroyed.mockRestore();
      await sessions.closeAll();
      document.destroy();
    }
  });

  test('a session whose document is still admitted when its creation finishes is installed once for every caller', async () => {
    const document = new Document('a');
    const rig = exactHocuspocus(() => document);
    const held = Promise.withResolvers<void>();
    rig.opening.held = held;
    const sessions = new AgentSessionManager(rig.hocuspocus as never, {
      admitsDocument: () => true,
    });
    try {
      const creating = sessions.getSession('a', 'agent-racing');
      await rig.reached;
      const joining = sessions.getSession('a', 'agent-racing');
      held.resolve();
      const [created, joined] = await Promise.all([creating, joining]);

      expect(joined).toBe(created);
      expect(created.dc.document).toBe(document);
      expect(sessions.hasSession('a', 'agent-racing')).toBe(true);
      expect(rig.disconnected).toEqual([]);
    } finally {
      held.resolve();
      await sessions.closeAll();
      document.destroy();
    }
  });

  test('a session installed for the page that replaced a retired one survives a stale keepalive cleanup begun while it was pending and every close of the retired page', async () => {
    const retiredPage = new Document('a');
    const replacement = new Document('a');
    const retired = new Set<Document>();
    let attached = retiredPage;
    const rig = exactHocuspocus(() => attached);
    const sessions = new AgentSessionManager(rig.hocuspocus as never, {
      admitsDocument: (candidate) => !retired.has(candidate),
    });
    const retiredGate = Promise.withResolvers<void>();
    const opening = Promise.withResolvers<void>();
    let generation = 1;
    try {
      await sessions.getSession('a', 'agent-alice');
      retired.add(retiredPage);
      rig.gates.set('alice', retiredGate);
      const retiring = sessions.closeForDocument(retiredPage);
      attached = replacement;
      rig.opening.held = opening;
      const installing = sessions.getSession('a', 'agent-alice');
      await rig.reached;
      const staleCleanup = sessions.closeAllForAgent('agent-alice', () => generation === 1);
      generation = 2;
      opening.resolve();
      const installed = await installing;
      await staleCleanup;
      const lateRetirement = sessions.closeForDocument(retiredPage);
      await settle();
      retiredGate.resolve();
      await Promise.all([retiring, lateRetirement]);

      expect(installed.dc.document).toBe(replacement);
      expect(sessions.hasSession('a', 'agent-alice')).toBe(true);
      expect(rig.disconnected).toEqual([{ document: retiredPage, agent: 'alice' }]);
    } finally {
      retiredGate.resolve();
      opening.resolve();
      await sessions.closeAll();
      retiredPage.destroy();
      replacement.destroy();
    }
  });

  test('closing one document waits for its own closing sessions and leaves the sessions and closings of a later document under the same name alone', async () => {
    const old = new Document('a');
    const later = new Document('a');
    let attached = old;
    const rig = exactHocuspocus(() => attached);
    const sessions = new AgentSessionManager(rig.hocuspocus as never);
    const oldGate = Promise.withResolvers<void>();
    const laterGate = Promise.withResolvers<void>();
    try {
      await sessions.getSession('a', 'agent-old-live');
      await sessions.getSession('a', 'agent-old-closing');
      attached = later;
      await sessions.getSession('a', 'agent-later-live');
      await sessions.getSession('a', 'agent-later-closing');
      rig.gates.set('old-closing', oldGate);
      rig.gates.set('later-closing', laterGate);
      const oldClosing = sessions.closeSession('a', 'agent-old-closing');
      const laterClosing = sessions.closeSession('a', 'agent-later-closing');

      let closed = false;
      const closing = sessions.closeForDocument(old).then(() => {
        closed = true;
      });
      expect(sessions.hasSession('a', 'agent-old-live')).toBe(false);
      expect(sessions.hasSession('a', 'agent-later-live')).toBe(true);
      await settle();
      expect(closed).toBe(false);

      oldGate.resolve();
      await settle();
      expect(closed).toBe(true);
      await closing;
      await oldClosing;
      expect(rig.disconnected).toEqual([
        { document: old, agent: 'old-live' },
        { document: old, agent: 'old-closing' },
      ]);
      expect(sessions.hasSession('a', 'agent-later-live')).toBe(true);

      laterGate.resolve();
      await laterClosing;
      expect(rig.disconnected.filter(({ document }) => document === later)).toEqual([
        { document: later, agent: 'later-closing' },
      ]);
    } finally {
      oldGate.resolve();
      laterGate.resolve();
      await sessions.closeAll();
      old.destroy();
      later.destroy();
    }
  });
});

describe('closeAllForAgent', () => {
  test('a reconnected owner retains sessions that were pending when stale cleanup began', async () => {
    const { promise: opening, resolve: entered } = Promise.withResolvers<void>();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const open = mockHocuspocus.openDirectConnection;
    mockHocuspocus.openDirectConnection = async (name) => {
      entered();
      await held;
      const connection = await open(name);
      vi.spyOn(connection, 'disconnect');
      return connection;
    };
    const pending = manager.getSession('doc.md', 'agent-alice');
    await opening;
    let current = true;
    const closing = manager.closeAllForAgent('agent-alice', () => current);
    current = false;
    release();
    const session = await pending;
    await closing;
    expect(manager.hasSession('doc.md', 'agent-alice')).toBe(true);
    expect(session.dc.disconnect).not.toHaveBeenCalled();
  });

  test('closes all docs for an agent, leaving others intact', async () => {
    await manager.getSession('doc-a.md', 'agent-alice');
    await manager.getSession('doc-b.md', 'agent-alice');
    await manager.getSession('doc-a.md', 'agent-bob');

    await manager.closeAllForAgent('agent-alice');

    expect(manager.hasSession('doc-a.md', 'agent-alice')).toBe(false);
    expect(manager.hasSession('doc-b.md', 'agent-alice')).toBe(false);
    expect(manager.hasSession('doc-a.md', 'agent-bob')).toBe(true);
  });
});

describe('closeAll', () => {
  test('without documentPath: closes every session', async () => {
    await manager.getSession('doc-a.md', 'agent-alice');
    await manager.getSession('doc-b.md', 'agent-bob');

    await manager.closeAll();

    expect(manager.hasSession('doc-a.md', 'agent-alice')).toBe(false);
    expect(manager.hasSession('doc-b.md', 'agent-bob')).toBe(false);
  });

  test('with documentPath: delegates to closeAllForDoc', async () => {
    await manager.getSession('doc-a.md', 'agent-alice');
    await manager.getSession('doc-b.md', 'agent-alice');

    await manager.closeAll('doc-a.md');

    expect(manager.hasSession('doc-a.md', 'agent-alice')).toBe(false);
    expect(manager.hasSession('doc-b.md', 'agent-alice')).toBe(true);
  });
});

describe('per-session origin — US-007', () => {
  test('D30: concurrent getSession calls produce exactly one openDirectConnection call', async () => {
    const [session1, session2] = await Promise.all([
      manager.getSession('doc.md', 'agent-alice'),
      manager.getSession('doc.md', 'agent-alice'),
    ]);
    expect(session1).toBe(session2);
    expect(mockHocuspocus.openedDocs.filter((d) => d === 'doc.md')).toHaveLength(1);
  });

  test('D23: session.origin is deep-frozen — mutation throws in strict mode', async () => {
    const session = await manager.getSession('doc.md', 'agent-alice');
    expect(Object.isFrozen(session.origin)).toBe(true);
    expect(Object.isFrozen(session.origin.context)).toBe(true);
    expect(() => {
      // @ts-expect-error Intentional invalid write to the local transaction origin to exercise runtime freezing.
      session.origin.source = 'remote';
    }).toThrow(TypeError);
  });

  test('object-identity-unique: origins from different sessions are not ===', async () => {
    const sessionA = await manager.getSession('doc.md', 'agent-alice');
    const sessionB = await manager.getSession('doc.md', 'agent-bob');
    expect(sessionA.origin).not.toBe(sessionB.origin);
  });

  test('SessionRecord carries correct agentId and documentPath', async () => {
    const session = await manager.getSession('doc.md', 'agent-alice');
    expect(session.agentId).toBe('agent-alice');
    expect(session.documentPath).toBe('doc.md');
  });

  test('session_id in origin context is RAW (unprefixed) even when agentId is prefixed', async () => {
    const session = await manager.getSession('doc.md', 'agent-85aabbcc-1234');
    expect(session.agentId).toBe('agent-85aabbcc-1234');
    expect(session.origin.context.session_id).toBe('85aabbcc-1234');
    expect(session.undoOrigin.context.session_id).toBe('85aabbcc-1234');
  });

  test('session_id in origin context is unchanged when agentId has no prefix', async () => {
    const session = await manager.getSession('doc.md', 'claude-1');
    expect(session.agentId).toBe('claude-1');
    expect(session.origin.context.session_id).toBe('claude-1');
    expect(session.undoOrigin.context.session_id).toBe('claude-1');
  });
});

describe('per-session UndoManager — US-008', () => {
  test('the session UndoManager tracks edits but excludes undo operations', async () => {
    const session = await manager.getSession('doc.md', 'agent-alice');
    expect(session.um).toBeInstanceOf(Y.UndoManager);
    expect(session.um.trackedOrigins.has(session.origin)).toBe(true);
    expect(session.um.trackedOrigins.has(session.undoOrigin)).toBe(false);
  });

  test('session.undoOrigin is deep-frozen', async () => {
    const session = await manager.getSession('doc.md', 'agent-alice');
    expect(Object.isFrozen(session.undoOrigin)).toBe(true);
    expect(Object.isFrozen(session.undoOrigin.context)).toBe(true);
  });

  test('different sessions have independent UndoManagers (not ===)', async () => {
    const sessionA = await manager.getSession('doc.md', 'agent-alice');
    const sessionB = await manager.getSession('doc.md', 'agent-bob');
    expect(sessionA.um).not.toBe(sessionB.um);
  });

  test('um.destroy() is called on closeSession — subsequent doc transact does not push to undoStack', async () => {
    const session = await manager.getSession('doc.md', 'agent-alice');
    await manager.closeSession('doc.md', 'agent-alice');
    expect(session.um.undoStack.length).toBe(0);
  });
});

describe('bindStagedWriter', () => {
  test('two publications through one bound writer are two undo frames whatever time separates them', async () => {
    const path = storedDocumentPath('notes.md');
    const document = new Document(path);
    const source = document.getText('source');
    const stopObservers = setupServerObservers({
      doc: document,
      xmlFragment: document.getXmlFragment('default'),
      ytext: source,
      mdManager: new MarkdownManager({ extensions: sharedExtensions }),
      schema: getSchema(sharedExtensions),
    });
    const sessions = new AgentSessionManager({
      documents: new Map([[path, document]]),
      loadingDocuments: new Set<string>(),
      openDirectConnection: async () => ({ document, disconnect: async () => {} }),
    } as never);
    try {
      const session = await sessions.getSession(path, 'agent-shell');
      session.um.captureTimeout = Number.POSITIVE_INFINITY;
      const writer = sessions.bindStagedWriter(path, 'epoch-1', 'agent-shell', undefined);
      if (writer === undefined) throw new Error('the resident document must accept a bound writer');
      const append = (line: string) =>
        writer.publish(async (origin) => {
          const body = `${source.toString()}${line}\n\n`;
          document.transact(() => composeAndWriteRawBody(document, body, 'agent'), origin);
          return true;
        });

      const published = [await append('First edit.'), await append('Second edit.')];
      expect(source.toString()).toBe('First edit.\n\nSecond edit.\n\n');

      expect(applyAgentUndo(session, 1).undone).toBe(true);
      expect({ published, afterUndo: source.toString() }).toEqual({
        published: [true, true],
        afterUndo: 'First edit.\n\n',
      });
    } finally {
      await sessions.closeAll();
      stopObservers();
      document.destroy();
    }
  });
});

describe('applyAgentUndo — a growth line', () => {
  const LINE = 120;
  const MEMBER = { source: 'member' };

  function realDocument(documentPath: string): AgentDirectConnection {
    const document = Object.assign(new Y.Doc(), {
      name: documentPath,
      awareness: { setLocalState() {}, setLocalStateField() {} },
    });
    let disconnected = false;
    return {
      document,
      disconnect: async () => {
        disconnected = true;
      },
      isDisconnected: () => disconnected,
      transact: () => {},
    } as unknown as AgentDirectConnection;
  }

  async function sessionOver(
    text: string,
    documentPath = `src/grow-${Math.random().toString(36).slice(2)}.ts`,
  ) {
    const connection = realDocument(documentPath);
    const growing = new AgentSessionManager({
      openDirectConnection: async () => connection,
    } as never);
    onTestFinished(() => growing.closeAll());
    const session = await growing.getSession(documentPath, 'agent-grower');
    const source = session.dc.document.getText('source');
    session.dc.document.transact(() => source.insert(0, text), MEMBER);
    return { session, source };
  }

  function agentEdit(
    session: Awaited<ReturnType<typeof sessionOver>>['session'],
    change: () => void,
  ): void {
    session.dc.document.transact(change, session.origin);
    session.um.stopCapturing();
  }

  test('an undo that would take the source past the line is refused with the size line and changes nothing', async () => {
    const { session, source } = await sessionOver('a'.repeat(100));
    agentEdit(session, () => source.delete(0, 30));
    session.dc.document.transact(() => source.insert(0, 'm'.repeat(30)), MEMBER);
    const before = source.toString();

    expect(() => applyAgentUndo(session, 1, undefined, LINE).undone).toThrow(
      expect.objectContaining({
        name: 'AgentWriteRefusedError',
        reason: 'document-too-large',
        message: expect.stringContaining('130 UTF-8 bytes'),
      }),
    );
    expect(source.toString()).toBe(before);
    expect(session.um.undoStack.length).toBe(1);
  });

  test('a refused undo on a document keeps the document wording', async () => {
    const { session, source } = await sessionOver('a'.repeat(100), 'notes/grow.md');
    agentEdit(session, () => source.delete(0, 30));
    session.dc.document.transact(() => source.insert(0, 'm'.repeat(30)), MEMBER);

    expect(() => applyAgentUndo(session, 1, undefined, LINE).undone).toThrow(
      expect.objectContaining({
        reason: 'document-too-large',
        message: expect.stringContaining('over the 120-byte document limit'),
      }),
    );
  });

  test('an undo that ends within the line is applied', async () => {
    const { session, source } = await sessionOver('a'.repeat(100));
    agentEdit(session, () => source.delete(0, 30));

    expect(applyAgentUndo(session, 1, undefined, LINE).undone).toBe(true);
    expect(source.toString()).toBe('a'.repeat(100));
  });

  test('the line counts what every popped frame does, not only the newest', async () => {
    const { session, source } = await sessionOver('a'.repeat(100));
    agentEdit(session, () => source.delete(0, 30));
    agentEdit(session, () => source.insert(0, 'b'.repeat(10)));
    session.dc.document.transact(() => source.insert(0, 'm'.repeat(30)), MEMBER);

    expect(() => applyAgentUndo(session, 'all', undefined, LINE).undone).toThrow(
      expect.objectContaining({ reason: 'document-too-large' }),
    );
    expect(session.um.undoStack.length).toBe(2);
    expect(applyAgentUndo(session, 1, undefined, LINE).undone).toBe(true);
    expect(source.toString()).toBe(`${'m'.repeat(30)}${'a'.repeat(70)}`);
  });

  test('text an earlier undo restored is removed by the next undo, so that undo is not refused', async () => {
    const { session, source } = await sessionOver('a'.repeat(100));
    agentEdit(session, () => source.insert(0, 'x'.repeat(30)));
    agentEdit(session, () => source.delete(0, 30));
    expect(applyAgentUndo(session, 1).undone).toBe(true);
    expect(source.length).toBe(130);

    expect(applyAgentUndo(session, 1, undefined, LINE).undone).toBe(true);
    expect(source.toString()).toBe('a'.repeat(100));
  });
});

describe('applyAgentUndo — step drain semantics (V0-14)', () => {
  test("steps 'all' drains every UM frame in one call and reports it", async () => {
    const session = await manager.getSession('doc-drain.md', 'agent-drain');
    const ytext = session.dc.document.getText('source');

    session.dc.document.transact(() => ytext.insert(0, 'a'), session.origin);
    session.um.stopCapturing();
    session.dc.document.transact(() => ytext.insert(0, 'b'), session.origin);
    session.um.stopCapturing();
    session.dc.document.transact(() => ytext.insert(0, 'c'), session.origin);

    expect(session.um.undoStack.length).toBe(3);

    const undone = applyAgentUndo(session, 'all').undone;
    expect(undone).toBe(true);
    expect(session.um.undoStack.length).toBe(0);

    const undoneAgain = applyAgentUndo(session, 'all').undone;
    expect(undoneAgain).toBe(false);
  });

  test('one step pops exactly one frame', async () => {
    const session = await manager.getSession('doc-last.md', 'agent-last');
    const ytext = session.dc.document.getText('source');

    session.dc.document.transact(() => ytext.insert(0, 'x'), session.origin);
    session.um.stopCapturing();
    session.dc.document.transact(() => ytext.insert(0, 'y'), session.origin);

    expect(session.um.undoStack.length).toBe(2);

    const undone = applyAgentUndo(session, 1).undone;
    expect(undone).toBe(true);
    expect(session.um.undoStack.length).toBe(1);
  });

  test('a new edit after a text-changing undo leaves the earlier step independently undoable', async () => {
    const session = await manager.getSession('notes', 'writer');
    const doc = session.dc.document;
    const source = doc.getText('source');
    const append = (text: string) =>
      doc.transact(() => source.insert(source.length, text), session.origin);
    session.um.captureTimeout = Number.POSITIVE_INFINITY;

    append('first');
    session.um.stopCapturing();
    append(' second');
    expect(applyAgentUndo(session, 1).undone).toBe(true);
    expect(source.toString()).toBe('first');

    append(' third');
    expect(source.toString()).toBe('first third');
    expect(applyAgentUndo(session, 1).undone).toBe(true);
    expect(source.toString()).toBe('first');
    expect(applyAgentUndo(session, 1).undone).toBe(true);
    expect(source.toString()).toBe('');
  });

  test('a step count pops that many newest frames, counts them and keeps the rest', async () => {
    const session = await manager.getSession('doc-count.md', 'agent-count');
    const ytext = session.dc.document.getText('source');

    for (const ch of ['a', 'b', 'c', 'd']) {
      session.dc.document.transact(() => ytext.insert(0, ch), session.origin);
      session.um.stopCapturing();
    }
    expect(session.um.undoStack.length).toBe(4);

    expect(applyAgentUndo(session, 2)).toEqual({
      undone: true,
      undoneSteps: 2,
    });
    expect(ytext.toString()).toBe('ba');
    expect(session.um.undoStack.length).toBe(2);
  });

  test('last undo cannot fall through an edit already removed by a collaborator', async () => {
    const session = await manager.getSession('notes', 'writer');
    const doc = session.dc.document;
    const source = doc.getText('source');
    doc.transact(() => source.insert(0, 'first'), session.origin);
    session.um.stopCapturing();
    doc.transact(() => source.insert(source.length, ' latest'), session.origin);
    doc.transact(() => {
      source.delete(5, 7);
      source.insert(source.length, ' from peer');
    });
    expect(applyAgentUndo(session, 1).undone).toBe(false);
    expect(applyAgentUndo(session, 1).undone).toBe(false);
    expect(source.toString()).toBe('first from peer');
    expect(applyAgentUndo(session, 'all')).toEqual({
      undone: true,
      undoneSteps: 1,
    });
    expect(source.toString()).toBe(' from peer');
  });

  test('taking back changed properties keeps the block whole that an app wrote anew meanwhile', async () => {
    const page = (status: string, owner: string, team: string) =>
      `---\nstatus: ${status}\nowner: ${owner}\nteam: ${team}\n---\n\nFirst words.\n`;
    const path = storedDocumentPath('notes.md');
    const document = new Document(path);
    const source = document.getText('source');
    source.insert(0, page('draft', 'Ada', 'north'));
    const stopObservers = setupServerObservers({
      doc: document,
      xmlFragment: document.getXmlFragment('default'),
      ytext: source,
      mdManager: new MarkdownManager({ extensions: sharedExtensions }),
      schema: getSchema(sharedExtensions),
    });
    const sessions = new AgentSessionManager({
      documents: new Map([[path, document]]),
      loadingDocuments: new Set<string>(),
      openDirectConnection: async () => ({ document, disconnect: async () => {} }),
    } as never);
    onTestFinished(async () => {
      await sessions.closeAll();
      stopObservers();
      document.destroy();
    });
    const session = await sessions.getSession(path, 'writer');
    const app = new Y.Doc();
    Y.applyUpdate(app, Y.encodeStateAsUpdate(document));
    bindFrontmatterDoc({ document: app, on() {}, off() {} }).patch({ status: 'done' });
    const written = page('draft', 'Bob', 'south');
    document.transact(() => composeAndWriteRawBody(document, written, 'agent'), session.origin);
    Y.applyUpdate(document, Y.encodeStateAsUpdate(app));
    expect(source.toString()).toBe(page('done', 'Bob', 'south'));

    expect(applyAgentUndo(session, 1).undone).toBe(true);

    expect(source.toString()).toBe(page('done', 'Ada', 'north'));
    expect(document.getXmlFragment('default').toString()).toBe(
      '<paragraph>First words.</paragraph>',
    );
  });

  test.each([
    { age: ACTIVITY_TTL_MS, retained: true },
    { age: ACTIVITY_TTL_MS + 1, retained: false },
  ])(
    'undo restores the previous highlight at age $age only while fresh',
    async ({ age, retained }) => {
      const session = await manager.getSession('notes', 'writer');
      const doc = session.dc.document;
      const source = doc.getText('source');
      const highlights = doc.getMap('agent-flash');
      const start = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
      onTestFinished(() => clock.mockRestore());
      for (const text of ['first', ' second']) {
        const before = source.toString();
        doc.transact(() => {
          source.insert(source.length, text);
          flashAgentWrite(doc, before, { agentId: 'writer' });
        }, session.origin);
        session.um.stopCapturing();
        clock.mockReturnValue(start + 1);
      }
      expect(highlights.get('writer')).toMatchObject({ timestamp: start + 1 });
      clock.mockReturnValue(start + age);
      expect(applyAgentUndo(session, 1).undone).toBe(true);
      expect(source.toString()).toBe('first');
      expect(session.um.undoStack).toHaveLength(1);
      if (retained) expect(highlights.get('writer')).toMatchObject({ timestamp: start });
      else expect(highlights.has('writer')).toBe(false);
    },
  );

  test("undo keeps the highlight of another agent's edit made after the undone one", async () => {
    const undone = await manager.getSession('notes', 'undone');
    const peer = await manager.getSession('notes', 'peer');
    const doc = undone.dc.document;
    const source = doc.getText('source');
    const highlights = doc.getMap('agent-flash');
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    onTestFinished(() => clock.mockRestore());
    const write = ({ origin, agentId, um }: typeof undone, text: string) => {
      const before = source.toString();
      doc.transact(() => {
        source.insert(source.length, text);
        flashAgentWrite(doc, before, { agentId });
      }, origin);
      um.stopCapturing();
    };
    write(peer, 'first');
    now += ACTIVITY_TTL_MS + 1;
    write(undone, ' second');
    expect(highlights.has('peer')).toBe(false);
    now += 1;
    write(peer, ' third');
    const fresh = highlights.get('peer');
    expect(fresh).toMatchObject({ timestamp: now });

    expect(applyAgentUndo(undone, 1).undone).toBe(true);
    expect(source.toString()).toBe('first third');
    expect(highlights.toJSON()).toEqual({ peer: fresh });

    expect(applyAgentUndo(peer, 1).undone).toBe(true);
    expect(source.toString()).toBe('first');
    expect(highlights.toJSON()).toEqual({});
  });

  test('last undo of a highlighted edit a collaborator removed leaves earlier edits in place', async () => {
    const session = await manager.getSession('notes', 'writer');
    const doc = session.dc.document;
    const source = doc.getText('source');
    doc.transact(() => source.insert(0, 'first'), session.origin);
    session.um.stopCapturing();
    doc.transact(() => {
      const before = source.toString();
      source.insert(source.length, ' latest');
      flashAgentWrite(doc, before, { agentId: 'writer' });
    }, session.origin);
    session.um.stopCapturing();
    doc.transact(() => source.delete(5, 7));
    expect(source.toString()).toBe('first');
    expect(applyAgentUndo(session, 1)).toEqual({
      undone: false,
      undoneSteps: 1,
    });
    expect(applyAgentUndo(session, 1)).toEqual({
      undone: false,
      undoneSteps: 0,
    });
    expect(source.toString()).toBe('first');
  });

  test('an edit inside the capture window after a one-step undo that changed no text is its own step', async () => {
    const session = await manager.getSession('notes', 'writer');
    session.um.captureTimeout = Number.POSITIVE_INFINITY;
    const doc = session.dc.document;
    const source = doc.getText('source');
    doc.transact(() => source.insert(0, 'first'), session.origin);
    session.um.stopCapturing();
    doc.transact(() => {
      const before = source.toString();
      source.insert(source.length, ' latest');
      flashAgentWrite(doc, before, { agentId: 'writer' });
    }, session.origin);
    doc.transact(() => source.delete(5, 7));
    expect(applyAgentUndo(session, 1)).toEqual({
      undone: false,
      undoneSteps: 1,
    });
    doc.transact(() => source.insert(source.length, ' newest'), session.origin);
    expect(source.toString()).toBe('first newest');

    expect(applyAgentUndo(session, 1)).toEqual({
      undone: true,
      undoneSteps: 1,
    });
    expect(source.toString()).toBe('first');
    expect(applyAgentUndo(session, 1)).toEqual({
      undone: false,
      undoneSteps: 0,
    });
    expect(source.toString()).toBe('first');
  });

  test('an edit inside the capture window after an undo of several steps that changed no text is its own step', async () => {
    const session = await manager.getSession('notes', 'writer');
    session.um.captureTimeout = Number.POSITIVE_INFINITY;
    const doc = session.dc.document;
    const source = doc.getText('source');
    doc.transact(() => source.insert(0, 'first'), session.origin);
    session.um.stopCapturing();
    doc.transact(() => source.insert(source.length, ' second'), session.origin);
    session.um.stopCapturing();
    doc.transact(() => source.insert(source.length, ' third'), session.origin);
    doc.transact(() => source.delete('first'.length, ' second third'.length));
    expect(applyAgentUndo(session, 2).undone).toBe(false);

    doc.transact(() => source.insert(source.length, ' newest'), session.origin);
    expect(source.toString()).toBe('first newest');
    expect(applyAgentUndo(session, 1).undone).toBe(true);
    expect(source.toString()).toBe('first');
  });

  test('a later captured frame can be undone without crossing an uncaptured write', async () => {
    const session = await manager.getSession('notes', 'writer');
    const doc = session.dc.document;
    const source = doc.getText('source');
    doc.transact(() => source.insert(0, 'first'), session.origin);
    doc.transact(() => source.insert(source.length, ' landed'));
    manager.markUncapturedWrite('notes', 'writer', doc);
    expect(applyAgentUndo(session, 1).undone).toBe(false);
    doc.transact(() => source.insert(source.length, ' newest'), session.origin);
    expect(applyAgentUndo(session, 2).undone).toBe(true);
    expect(source.toString()).toBe('first landed');
    expect(applyAgentUndo(session, 1).undone).toBe(false);
  });

  test('a step count above the stack drains it and counts only the frames there were', async () => {
    const session = await manager.getSession('doc-count-clamp.md', 'agent-count-clamp');
    const ytext = session.dc.document.getText('source');

    session.dc.document.transact(() => ytext.insert(0, 'x'), session.origin);
    session.um.stopCapturing();
    session.dc.document.transact(() => ytext.insert(0, 'y'), session.origin);
    expect(session.um.undoStack.length).toBe(2);

    expect(applyAgentUndo(session, 99)).toEqual({
      undone: true,
      undoneSteps: 2,
    });
    expect(session.um.undoStack.length).toBe(0);
  });

  test('a step count of zero is a no-op', async () => {
    const session = await manager.getSession('doc-count-zero.md', 'agent-count-zero');
    const ytext = session.dc.document.getText('source');
    session.dc.document.transact(() => ytext.insert(0, 'z'), session.origin);
    expect(session.um.undoStack.length).toBe(1);

    expect(applyAgentUndo(session, 0).undone).toBe(false);
    expect(session.um.undoStack.length).toBe(1);
  });

  test('every step count on an empty stack undoes nothing and counts no step', async () => {
    const session = await manager.getSession('doc-empty.md', 'agent-empty');
    expect(session.um.undoStack.length).toBe(0);
    expect(applyAgentUndo(session, 'all')).toEqual({
      undone: false,
      undoneSteps: 0,
    });
    expect(applyAgentUndo(session, 1)).toEqual({
      undone: false,
      undoneSteps: 0,
    });
  });

  test('post-undo XmlFragment uses embedResolver for `![[file]]` refs', async () => {
    const session = await manager.getSession('doc-resolve.md', 'agent-resolve');
    const xmlFragment = session.dc.document.getXmlFragment('default');
    const ytext = session.dc.document.getText('source');

    const embedResolver = {
      resolveEmbed: (basename: string) =>
        basename === 'photo.png' ? 'attachments/photo.png' : null,
      sourcePath: 'doc-resolve.md',
    };

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '![[photo.png]]\n',
        'replace',
        embedResolver,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    session.um.stopCapturing();

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '# Heading\n',
        'replace',
        embedResolver,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);

    expect(ytext.toString()).toContain('# Heading');

    const undone = applyAgentUndo(session, 1, embedResolver).undone;
    expect(undone).toBe(true);

    const schema = getSchema(sharedExtensions);
    const pmJson = yXmlFragmentToProseMirrorRootNode(xmlFragment, schema).toJSON();
    const node = pmJson.content?.[0] as
      | { type?: string; attrs?: { componentName?: string; props?: Record<string, unknown> } }
      | undefined;
    expect(node?.type).toBe('jsxComponent');
    expect(node?.attrs?.componentName).toBe('WikiEmbedImage');
    expect(node?.attrs?.props?.src).toBe('/attachments/photo.png');
    expect(node?.attrs?.props?.target).toBe('photo.png');
  });
});

describe('applyAgentUndo — Y.Text-is-truth contract (FR-40)', () => {
  test('preserves CRLF line endings across undo (no canonicalize-write-back)', async () => {
    const session = await manager.getSession('doc-crlf.md', 'agent-crlf');
    const ytext = session.dc.document.getText('source');

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '__foo__\r\nLine 2.\r\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    expect(ytext.toString()).toBe('__foo__\r\nLine 2.\r\n');

    session.um.stopCapturing();

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '# Heading\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);

    const undone = applyAgentUndo(session, 1).undone;
    expect(undone).toBe(true);

    expect(ytext.toString()).toBe('__foo__\r\nLine 2.\r\n');
  });

  test('preserves doc-start `---` (no canonicalize to `***\\n\\n`) across undo', async () => {
    const session = await manager.getSession('doc-start-dashes.md', 'agent-dashes');
    const ytext = session.dc.document.getText('source');

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '---\n# H\n\nBody.\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    expect(ytext.toString()).toBe('---\n# H\n\nBody.\n');

    session.um.stopCapturing();

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '# Other\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);

    const undone = applyAgentUndo(session, 1).undone;
    expect(undone).toBe(true);

    expect(ytext.toString()).toBe('---\n# H\n\nBody.\n');
    expect(ytext.toString().startsWith('---\n')).toBe(true);
    expect(ytext.toString().includes('***')).toBe(false);
  });

  test('preserves user-form delimiter `__foo__` across undo (FR-25 alignment check)', async () => {
    const session = await manager.getSession('doc-delimiter.md', 'agent-delim');
    const ytext = session.dc.document.getText('source');

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '__bold__ and _italic_\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    session.um.stopCapturing();

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '# Heading\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);

    const undone = applyAgentUndo(session, 1).undone;
    expect(undone).toBe(true);

    expect(ytext.toString()).toBe('__bold__ and _italic_\n');
    expect(ytext.toString().includes('**bold**')).toBe(false);
    expect(ytext.toString().includes('*italic*')).toBe(false);
  });

  test("steps 'all' drains across multiple source-form writes — final state empty", async () => {
    const session = await manager.getSession('doc-session-drain.md', 'agent-drain');
    const ytext = session.dc.document.getText('source');

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '__a__\r\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    session.um.stopCapturing();

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '---\n# B\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    session.um.stopCapturing();

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '## H ##\nC\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);

    expect(session.um.undoStack.length).toBe(3);

    const undone = applyAgentUndo(session, 'all').undone;
    expect(undone).toBe(true);
    expect(session.um.undoStack.length).toBe(0);
    expect(ytext.toString()).toBe('');
  });
});

describe('empty / whitespace content writes (PRD-6835)', () => {
  test('replace with empty markdown clears the body and preserves frontmatter', async () => {
    const session = await manager.getSession('clear-me.md', 'agent-clear');
    const ytext = session.dc.document.getText('source');

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '---\ntitle: Keep Me\ntags: [a, b]\n---\n# Heading\n\nbody text\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    expect(ytext.toString()).toContain('# Heading');

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);

    const after = ytext.toString();
    expect(after).toContain('title: Keep Me');
    expect(after).toContain('tags: [a, b]');
    expect(after).not.toContain('# Heading');
    expect(after).not.toContain('body text');
    expect(stripFrontmatter(after).body.trim()).toBe('');
  });

  test('replace with empty markdown on a frontmatter-less doc clears to empty (bridge converges)', async () => {
    const session = await manager.getSession('clear-plain.md', 'agent-clear-plain');
    const ytext = session.dc.document.getText('source');

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '# Hello\n\nworld\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    expect(ytext.toString()).toContain('# Hello');

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);

    expect(ytext.toString()).toBe('');
    const schema = getSchema(sharedExtensions);
    const node = yXmlFragmentToProseMirrorRootNode(
      session.dc.document.getXmlFragment('default'),
      schema,
    );
    expect(node.textContent).toBe('');
  });

  test('append with empty markdown is a no-op (no \\n\\n injection, byte-unchanged)', async () => {
    const session = await manager.getSession('append-empty.md', 'agent-append');
    const ytext = session.dc.document.getText('source');

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '# Notes\n\nalpha\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    const before = ytext.toString();

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '',
        'append',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);

    expect(ytext.toString()).toBe(before);
  });

  test('prepend with empty markdown is a no-op (byte-unchanged)', async () => {
    const session = await manager.getSession('prepend-empty.md', 'agent-prepend');
    const ytext = session.dc.document.getText('source');

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '# Notes\n\nalpha\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    const before = ytext.toString();

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '',
        'prepend',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);

    expect(ytext.toString()).toBe(before);
  });

  test('frontmatter-only append is a no-op (payload FM dropped, body empty)', async () => {
    const session = await manager.getSession('append-fm-only.md', 'agent-append-fm');
    const ytext = session.dc.document.getText('source');

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '# Notes\n\nalpha\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    const before = ytext.toString();

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '---\nx: 1\n---\n',
        'append',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);

    expect(ytext.toString()).toBe(before);
  });

  test('append normalizes the seam to a single blank line when the body ends with a newline (PRD-6837 #3)', async () => {
    const session = await manager.getSession('append-seam.md', 'agent-seam');
    const ytext = session.dc.document.getText('source');

    session.dc.document.transact(() => {
      ytext.insert(0, 'alpha line\n');
    }, session.origin);

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        'beta line',
        'append',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);

    expect(ytext.toString()).toBe('alpha line\n\nbeta line');
    expect(ytext.toString()).not.toContain('\n\n\n');
  });

  test('prepend normalizes the seam to a single blank line when bodies carry edge newlines (PRD-6837 #3)', async () => {
    const session = await manager.getSession('prepend-seam.md', 'agent-seam-pre');
    const ytext = session.dc.document.getText('source');

    session.dc.document.transact(() => {
      ytext.insert(0, '\nalpha line');
    }, session.origin);

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        'beta line\n',
        'prepend',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);

    expect(ytext.toString()).toBe('beta line\n\nalpha line');
    expect(ytext.toString()).not.toContain('\n\n\n');
  });
});

describe('applyAgentMarkdownWrite — position: "replace" atomic-overwrite contract (PRD-6667)', () => {
  test('starts peer protection after a slow replace finishes', async () => {
    const first = await manager.getSession('slow-replace.md', 'agent-a');
    const clock = vi
      .spyOn(Date, 'now')
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(4_000)
      .mockReturnValueOnce(4_000)
      .mockReturnValue(4_001);
    try {
      first.dc.document.transact(() => {
        applyAgentMarkdownWrite(
          first.dc.document,
          '# First replacement\n',
          'replace',
          undefined,
          undefined,
          undefined,
          sessionWriterId(first),
        );
      }, first.origin);
      expect(() =>
        first.dc.document.transact(
          () => {
            applyAgentMarkdownWrite(
              first.dc.document,
              '# Peer replacement\n',
              'replace',
              undefined,
              undefined,
              undefined,
              sessionWriterId({ agentId: 'agent-b' }),
            );
          },
          { agentId: 'agent-b' },
        ),
      ).toThrow(ConcurrentOverwriteRefusedError);
    } finally {
      clock.mockRestore();
    }
  });

  test('replace overwrites prior bytes atomically — full delete + full insert, not DMP-incremental merge', async () => {
    const session = await manager.getSession('doc-replace-shape.md', 'agent-shape');
    const ytext = session.dc.document.getText('source');

    const seed = 'aaaa bbbb cccc\n';
    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        seed,
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    expect(ytext.toString()).toBe(seed);

    let insertCharCount = 0;
    let deleteCharCount = 0;
    const observer = (event: Y.YTextEvent): void => {
      for (const change of event.changes.delta) {
        if (change.insert && typeof change.insert === 'string') {
          insertCharCount += change.insert.length;
        }
        if (change.delete) deleteCharCount += change.delete;
      }
    };
    ytext.observe(observer);

    const replacePayload = 'aaaa bbbb cccc and extra\n';
    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        replacePayload,
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    ytext.unobserve(observer);

    expect(insertCharCount).toBe(replacePayload.length);
    expect(deleteCharCount).toBe(seed.length);
  });

  test("position 'patch' (edit_document) writes incrementally and clears on empty body (not a no-op)", async () => {
    const session = await manager.getSession('doc-patch-incremental.md', 'agent-patch-inc');
    const ytext = session.dc.document.getText('source');

    const seed = 'head line\n\naaaa bbbb cccc\n\ntail line\n';
    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        seed,
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    expect(ytext.toString()).toBe(seed);

    let insertCharCount = 0;
    let deleteCharCount = 0;
    const observer = (event: Y.YTextEvent): void => {
      for (const change of event.changes.delta) {
        if (change.insert && typeof change.insert === 'string') {
          insertCharCount += change.insert.length;
        }
        if (change.delete) deleteCharCount += change.delete;
      }
    };
    ytext.observe(observer);
    const patchedBody = 'head line\n\naaaa XXXX cccc\n\ntail line\n';
    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        patchedBody,
        'patch',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    ytext.unobserve(observer);

    expect(ytext.toString()).toBe(patchedBody);
    expect(deleteCharCount).toBeLessThan(seed.length);
    expect(insertCharCount).toBeLessThan(patchedBody.length);
    expect(deleteCharCount).toBeLessThanOrEqual('aaaa bbbb cccc\n'.length);
    expect(insertCharCount).toBeLessThanOrEqual('aaaa XXXX cccc\n'.length);

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '',
        'patch',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    expect(ytext.toString()).toBe('');

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        'restored\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '',
        'append',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    expect(ytext.toString()).toBe('restored\n');
  });

  test('single-writer replace lands payload bytes verbatim in Y.Text', async () => {
    const session = await manager.getSession('doc-replace-verbatim.md', 'agent-verbatim');
    const ytext = session.dc.document.getText('source');

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '# Heading\n\nOld body text.\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);

    const payload = '# Heading\n\nCompletely different body text.\n';
    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        payload,
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);

    expect(ytext.toString()).toBe(payload);
  });

  test('replace with FM in payload supersedes existing FM', async () => {
    const session = await manager.getSession('doc-fm-payload.md', 'agent-fm-payload');
    const ytext = session.dc.document.getText('source');

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '---\ntitle: Old\n---\nOld body.\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    expect(ytext.toString()).toContain('title: Old');

    const payload = '---\ntitle: New\n---\nNew body.\n';
    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        payload,
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);

    expect(ytext.toString()).toBe(payload);
    expect(ytext.toString()).toContain('title: New');
    expect(ytext.toString()).not.toContain('title: Old');
  });

  test('replace with body-only payload preserves existing FM', async () => {
    const session = await manager.getSession('doc-fm-preserve.md', 'agent-fm-preserve');
    const ytext = session.dc.document.getText('source');

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        '---\ntitle: Existing\n---\nOriginal body.\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);

    const bodyOnly = 'Body-only replacement, no FM.\n';
    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        bodyOnly,
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);

    expect(ytext.toString()).toContain('title: Existing');
    expect(ytext.toString()).toContain('Body-only replacement, no FM.');
    expect(ytext.toString()).not.toContain('Original body.');
  });

  test('replace with content identical to current state is a no-op (idempotent)', async () => {
    const session = await manager.getSession('doc-idempotent.md', 'agent-idempotent');
    const ytext = session.dc.document.getText('source');

    const content = '# Heading\n\nBody paragraph.\n';
    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        content,
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);

    let mutationCount = 0;
    const observer = (): void => {
      mutationCount++;
    };
    ytext.observe(observer);

    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        content,
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    ytext.unobserve(observer);

    expect(mutationCount).toBe(0);
    expect(ytext.toString()).toBe(content);
  });

  test('returns undefined when ytext matches intent (Site A negative path)', async () => {
    const session = await manager.getSession('doc-gate-negative.md', 'agent-gate-negative');
    let divergence: unknown;
    session.dc.document.transact(() => {
      divergence = applyAgentMarkdownWrite(
        session.dc.document,
        '# Heading\n\nBody.\n',
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    expect(divergence).toBeUndefined();
  });

  test('session.um.undo() after a replace restores prior bytes (one atomic UM frame)', async () => {
    const session = await manager.getSession('doc-replace-undo.md', 'agent-replace-undo');
    const ytext = session.dc.document.getText('source');

    const seed = '# Seed Heading\n\nSeed body text.\n';
    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        seed,
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    session.um.stopCapturing();

    const replacement = '# Replacement Heading\n\nDifferent body content.\n';
    session.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        session.dc.document,
        replacement,
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, session.origin);
    expect(ytext.toString()).toBe(replacement);

    const undone = applyAgentUndo(session, 1).undone;
    expect(undone).toBe(true);
    expect(ytext.toString()).toBe(seed);
    expect(applyAgentUndo(session, 1).undone).toBe(true);
    expect(ytext.toString()).toBe('');
  });

  test('an unchanged replacement leaves another session’s undo available', async () => {
    const first = await manager.getSession('unchanged.md', 'agent-first');
    const other = await manager.getSession('unchanged.md', 'agent-other');
    const source = first.dc.document.getText('source');
    first.dc.document.transact(() => source.insert(0, 'Still here.\n'), first.origin);
    other.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        other.dc.document,
        source.toString(),
        'replace',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, other.origin);

    expect(applyAgentUndo(first, 'all').undone).toBe(true);
    expect(source.toString()).toBe('');
  });

  test('restoring a letter on an empty page keeps the other writer’s deletion undoable', async () => {
    const first = await manager.getSession('empty.md', 'agent-first');
    const peer = await manager.getSession('empty.md', 'agent-peer');
    const source = first.dc.document.getText('source');
    source.insert(0, 'AB');
    first.dc.document.transact(() => source.delete(0, 1), first.origin);
    peer.dc.document.transact(() => source.delete(0, 1), peer.origin);
    expect(applyAgentUndo(first, 1).undone).toBe(true);
    expect(source.toString()).toBe('A');
    expect(applyAgentUndo(peer, 1).undone).toBe(true);
    expect(source.toString()).toBe('AB');
  });

  test('a targeted patch leaves another writer’s Undo in unchanged text', async () => {
    const first = await manager.getSession('part.md', 'agent-first');
    const peer = await manager.getSession('part.md', 'agent-peer');
    const source = first.dc.document.getText('source');
    source.insert(0, 'Alpha. Old.');
    peer.dc.document.transact(() => source.delete(2, 1), peer.origin);
    first.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        first.dc.document,
        'Alha. New.',
        'patch',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    }, first.origin);
    expect(applyAgentUndo(peer, 1).undone).toBe(true);
    expect(source.toString()).toBe('Alpha. New.');
  });

  test.each(['patch', 'undo', 'patch with final newline', 'text file'] as const)(
    'a %s that removes every source anchor ends the other writer’s old deletion',
    async (action) => {
      const name = action === 'text file' ? 'page.txt' : 'page.md';
      const first = await manager.getSession(name, 'agent-first');
      const peer = await manager.getSession(name, 'agent-peer');
      const doc = first.dc.document;
      const source = doc.getText('source');
      source.insert(0, 'Original');
      const write = (value: string, mode: 'replace' | 'patch') =>
        doc.transact(() => {
          applyAgentMarkdownWrite(doc, value, mode, undefined, undefined, undefined, undefined);
        }, first.origin);
      const newline = action === 'patch with final newline' ? '\n' : '';
      write(`Alpha${newline}`, 'replace');
      peer.dc.document.transact(() => source.delete(2, 1), peer.origin);
      expect(source.toString()).toBe(`Alha${newline}`);
      if (action !== 'undo') write(`Z${newline}`, 'patch');
      else expect(applyAgentUndo(first, 1).undone).toBe(true);

      expect(applyAgentUndo(peer, 'all')).toEqual({ undone: false, undoneSteps: 0 });
      expect(source.toString()).toBe(action === 'undo' ? 'Original' : `Z${newline}`);
    },
  );

  test('refuses a peer replace when a backward clock step future-dates the peer stamp', async () => {
    const first = await manager.getSession('backward-clock-step.md', 'agent-a');
    let nowMs = 4_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    try {
      first.dc.document.transact(() => {
        applyAgentMarkdownWrite(
          first.dc.document,
          '# First replacement\n',
          'replace',
          undefined,
          undefined,
          undefined,
          sessionWriterId(first),
        );
      }, first.origin);

      nowMs = 3_999;
      expect(() =>
        first.dc.document.transact(
          () => {
            applyAgentMarkdownWrite(
              first.dc.document,
              '# Peer replacement\n',
              'replace',
              undefined,
              undefined,
              undefined,
              sessionWriterId({ agentId: 'agent-b' }),
            );
          },
          { agentId: 'agent-b' },
        ),
      ).toThrow(ConcurrentOverwriteRefusedError);
    } finally {
      clock.mockRestore();
    }
  });

  test('admits a peer replace when the backward clock step reaches the guard window', async () => {
    const first = await manager.getSession('backward-clock-step-beyond-window.md', 'agent-a');
    let nowMs = 10_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    try {
      first.dc.document.transact(() => {
        applyAgentMarkdownWrite(
          first.dc.document,
          '# First replacement\n',
          'replace',
          undefined,
          undefined,
          undefined,
          sessionWriterId(first),
        );
      }, first.origin);

      nowMs = 10_000 - CONCURRENT_REPLACE_WINDOW_MS;
      expect(() =>
        first.dc.document.transact(
          () => {
            applyAgentMarkdownWrite(
              first.dc.document,
              '# Peer replacement\n',
              'replace',
              undefined,
              undefined,
              undefined,
              sessionWriterId({ agentId: 'agent-b' }),
            );
          },
          { agentId: 'agent-b' },
        ),
      ).not.toThrow();
    } finally {
      clock.mockRestore();
    }
  });

  test('adopting a create again keeps the creator protected by its later write', async () => {
    const documentId = parseDocId('doc_fresh_create_later_write');
    const creator = await manager.getSession('fresh-create-later-write.md', 'agent-a');
    const createdAtMs = 10_000;
    let nowMs = createdAtMs;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    onTestFinished(() => clock.mockRestore());
    const creatorWriterId = sessionWriterId(creator);
    assert.ok(creatorWriterId);
    manager.recordAgentCreate(documentId, creatorWriterId);

    nowMs = createdAtMs + CONCURRENT_REPLACE_WINDOW_MS - 500;
    manager.adoptAgentCreates(documentId, creator.dc.document);
    creator.dc.document.transact(() => {
      applyAgentMarkdownWrite(
        creator.dc.document,
        '# Creator rewrite\n',
        'replace',
        undefined,
        undefined,
        undefined,
        sessionWriterId(creator),
      );
    }, creator.origin);

    nowMs = createdAtMs + CONCURRENT_REPLACE_WINDOW_MS - 100;
    manager.adoptAgentCreates(documentId, creator.dc.document);

    nowMs = createdAtMs + CONCURRENT_REPLACE_WINDOW_MS + 500;
    manager.adoptAgentCreates(documentId, creator.dc.document);
    expect(() =>
      creator.dc.document.transact(
        () => {
          applyAgentMarkdownWrite(
            creator.dc.document,
            '# Peer replacement\n',
            'replace',
            undefined,
            undefined,
            undefined,
            sessionWriterId({ agentId: 'agent-c' }),
          );
        },
        { agentId: 'agent-c' },
      ),
    ).toThrow(ConcurrentOverwriteRefusedError);
    expect(creator.dc.document.getText('source').toString()).toContain('Creator rewrite');
  });

  test('a refused frontmatter-carrying replace leaves the edit-surface counter unchanged', async () => {
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
    const meterProvider = new MeterProvider({ readers: [reader] });
    metrics.disable();
    metrics.setGlobalMeterProvider(meterProvider);
    __resetFrontmatterTelemetryForTests();

    const readMcpWriteTotal = async (): Promise<number> => {
      await reader.forceFlush();
      return exporter
        .getMetrics()
        .flatMap((rm) => rm.scopeMetrics)
        .flatMap((sm) => sm.metrics)
        .filter((m) => m.descriptor.name === 'ok.frontmatter.edit_surface_total')
        .flatMap((m) => {
          assert(m.dataPointType === DataPointType.SUM);
          return m.dataPoints;
        })
        .filter((dp) => dp.attributes.source === 'mcp-write')
        .reduce((total, dp) => total + dp.value, 0);
    };

    const session = await manager.getSession('refused-fm-telemetry.md', 'agent-a');
    let nowMs = 4_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    try {
      session.dc.document.transact(() => {
        applyAgentMarkdownWrite(
          session.dc.document,
          'Body without frontmatter.\n',
          'replace',
          undefined,
          undefined,
          undefined,
          sessionWriterId(session),
        );
      }, session.origin);

      const peerPayload = '---\ntitle: Peer\n---\nPeer body.\n';
      nowMs = 4_500;
      expect(() =>
        session.dc.document.transact(
          () => {
            applyAgentMarkdownWrite(
              session.dc.document,
              peerPayload,
              'replace',
              undefined,
              undefined,
              undefined,
              sessionWriterId({ agentId: 'agent-b' }),
            );
          },
          { agentId: 'agent-b' },
        ),
      ).toThrow(ConcurrentOverwriteRefusedError);
      expect(await readMcpWriteTotal()).toBe(0);

      exporter.reset();
      nowMs = 10_000;
      session.dc.document.transact(
        () => {
          applyAgentMarkdownWrite(
            session.dc.document,
            peerPayload,
            'replace',
            undefined,
            undefined,
            undefined,
            sessionWriterId({ agentId: 'agent-b' }),
          );
        },
        { agentId: 'agent-b' },
      );
      expect(await readMcpWriteTotal()).toBe(1);
    } finally {
      clock.mockRestore();
      await meterProvider.shutdown();
      metrics.disable();
      __resetFrontmatterTelemetryForTests();
    }
  });

  test.each([
    {
      position: 'append',
      payload: 'Peer appended line.\n',
      expected: '# First replacement\n\nPeer appended line.\n',
    },
    {
      position: 'prepend',
      payload: 'Peer prepended line.\n',
      expected: 'Peer prepended line.\n\n# First replacement\n',
    },
    {
      position: 'patch',
      payload: '# First replacement\n\nPeer patched line.\n',
      expected: '# First replacement\n\nPeer patched line.\n',
    },
  ] as const)(
    'admits a peer $position in the same window that refuses a peer replace',
    async ({ position, payload, expected }) => {
      const first = await manager.getSession(`peer-${position}.md`, 'agent-a');
      const ytext = first.dc.document.getText('source');
      let nowMs = 4_000;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
      try {
        first.dc.document.transact(() => {
          applyAgentMarkdownWrite(
            first.dc.document,
            '# First replacement\n',
            'replace',
            undefined,
            undefined,
            undefined,
            sessionWriterId(first),
          );
        }, first.origin);

        nowMs = 4_500;
        expect(() =>
          first.dc.document.transact(
            () => {
              applyAgentMarkdownWrite(
                first.dc.document,
                '# Peer replacement\n',
                'replace',
                undefined,
                undefined,
                undefined,
                sessionWriterId({ agentId: 'agent-b' }),
              );
            },
            { agentId: 'agent-b' },
          ),
        ).toThrow(ConcurrentOverwriteRefusedError);
        expect(ytext.toString()).toBe('# First replacement\n');

        expect(() =>
          first.dc.document.transact(
            () => {
              applyAgentMarkdownWrite(
                first.dc.document,
                payload,
                position,
                undefined,
                undefined,
                undefined,
                sessionWriterId({ agentId: 'agent-b' }),
              );
            },
            { agentId: 'agent-b' },
          ),
        ).not.toThrow();
        expect(ytext.toString()).toBe(expected);
      } finally {
        clock.mockRestore();
      }
    },
  );
});
