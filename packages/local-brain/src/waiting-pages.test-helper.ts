import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { onTestFinished } from 'vitest';
import * as Y from 'yjs';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';
import { brainDatabasePath } from './state-root.ts';

export const TYPED = 'Typed in OpenKnowledge.\n';

async function typeInto(runtime: LocalBrainRuntime, documentName: DocumentPath): Promise<void> {
  const document = new Y.Doc();
  const { collaborationPersistence } = runtime.storage;
  type Load = Parameters<NonNullable<typeof collaborationPersistence.extension.onLoadDocument>>[0];
  try {
    await collaborationPersistence.extension.onLoadDocument?.({
      document,
      documentName,
    } as unknown as Load);
    await collaborationPersistence.captureAgentWrite?.({
      document,
      origin: { source: 'agent', agentId: 'writer' },
      documentName,
      attribution: { actor: 'agent-writer', session: 'typing', summary: undefined },
      mutate: (doc) => {
        const text = doc.getText('source');
        text.insert(text.length, TYPED);
      },
    });
  } finally {
    document.destroy();
  }
}

export async function typeWhileTheFolderWaits(
  brain: { readonly folder: string; readonly stateRoot: string },
  pages: { readonly waiting: readonly string[]; readonly written?: readonly string[] },
): Promise<string> {
  const waiting = new Set<string>();
  const runtime = await openLocalBrainRuntime({
    folder: brain.folder,
    projectDir: brain.folder,
    stateRoot: brain.stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => {
      throw error;
    },
    holdPublication: (relPath) => waiting.has(relPath),
  });
  onTestFinished(() => runtime.close());
  await runtime.files.reconcile();
  for (const page of pages.waiting) waiting.add(page);
  for (const page of [...pages.waiting, ...(pages.written ?? [])])
    await typeInto(runtime, storedDocumentPath(page));
  await runtime.files.reconcile();
  await runtime.close();
  return runtime.project.projectId;
}

export async function damageStoredPage(
  brain: { readonly brainId: string; readonly stateRoot: string },
  page: string,
): Promise<void> {
  const db = openNodeSqliteDb(brainDatabasePath(brain.stateRoot, brain.brainId), {
    fileMustExist: true,
  });
  await db.query('DELETE FROM doc_md_heads');
  await db.query(
    'UPDATE doc_updates SET total_bytes = total_bytes + 1 WHERE doc_id = (SELECT doc_id FROM docs WHERE name = ?)',
    [page],
  );
  db.close();
}
