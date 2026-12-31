import type { HocuspocusProvider } from '@hocuspocus/provider';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { brainCapabilities, documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { skipToken } from '@tanstack/react-query';
import { act, cleanup, render } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import {
  type BrainAccess,
  bindBrowserBrainPrincipal,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
} from '@/lib/brain-capabilities';
import { useBrainCapacityNotice } from '@/lib/brain-capacity-notice';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import {
  markDocRefusedForStorage,
  resetBrainStorageStoreForTests,
} from '@/lib/brain-storage-store';
import { fileOpsWaitForSetup, getFileOpsCapabilities } from '@/lib/file-ops-capability-store';
import { endPageAccountSession, resetPageAccountForTests } from '@/lib/page-account';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import {
  canEditDocument,
  hasDocumentEditAccess,
  holdDocumentEditsForMove,
  useDocumentAccess,
} from './document-access';
import { markReadOnlyDocumentProvider } from './read-only-document';

vi.mock('@/lib/share/share-reads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/share/share-reads')>()),
  shareBrainReadOptions: () => ({ queryKey: ['no-brain-usage'], queryFn: skipToken }),
}));

const BRAIN_ID = 'brn_edit_access_matrix';

const FILE_ACCESS: FileAccess = {
  kind: 'file',
  workspaceId: 'review-team',
  brainId: BRAIN_ID,
  documentId: '22222222-2222-4333-8444-555555555555',
  path: storedDocumentPath('handbook/notes.md'),
  documentPath: 'handbook/notes',
  docExt: '.md',
  principalId: 'principal-reader',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

function providerDouble(): HocuspocusProvider {
  return { document: new Y.Doc() } as unknown as HocuspocusProvider;
}

const ordinaryProvider = providerDouble();
const readOnlyProvider = providerDouble();
markReadOnlyDocumentProvider(readOnlyProvider);

const HINTS = {
  none: null,
  editor: brainPrincipalFor('editor', 'principal-matrix'),
  viewer: brainPrincipalFor('viewer', 'principal-matrix'),
  commenter: {
    ...brainPrincipalFor('viewer', 'principal-matrix'),
    capabilities: {
      ...brainCapabilities({
        kind: 'role',
        standing: 'member',
        role: 'viewer',
        workspaceReadOnly: false,
      }).capabilities,
      comment: { allowed: true, reasons: [] },
    },
  },
} as const satisfies Record<string, Principal | null>;

const ENTRIES = {
  none: null,
  editor: { canEdit: true, canComment: true },
} as const satisfies Record<string, BrainAccess | null>;

type Hint = keyof typeof HINTS;
type Entry = keyof typeof ENTRIES;
const OPEN_STATES = {
  open: BRAIN_OPEN,
  checking: { phase: 'checking', done: 1, total: 3 },
  failed: {
    phase: 'failed',
    failures: [{ file: 'handbook/notes.md', mismatch: 'stored-copy' }],
    failureCount: 1,
  },
} as const satisfies Record<string, BrainOpenState>;

type Phase = keyof typeof OPEN_STATES;

interface Inputs {
  readonly entry?: Entry;
  readonly hint?: Hint;
  readonly host?: 'cloud' | 'local';
  readonly fileView?: boolean;
  readonly fileCapabilities?: FileAccess['capabilities'];
  readonly readOnlyProvider?: boolean;
  readonly updateRequired?: boolean;
  readonly sessionEnded?: boolean;
  readonly phase?: Phase;
  readonly pendingBrain?: boolean;
  readonly moving?: boolean;
}

interface Reading {
  readonly doc: string;
  readonly chrome: string;
  readonly capacity: string;
}

function shown(access: ReturnType<typeof useDocumentAccess>): string {
  const edits = `${access.canEdit ? 'E' : '-'}${access.canComment ? 'C' : '-'}`;
  return access.writeHold === null ? edits : `${edits}:${access.writeHold}`;
}

function Probe({
  provider,
  readings,
}: {
  readonly provider: HocuspocusProvider;
  readonly readings: Reading[];
}) {
  const doc = useDocumentAccess(provider);
  const chrome = useDocumentAccess();
  const capacity = useBrainCapacityNotice();
  readings.push({
    doc: shown(doc),
    chrome: shown(chrome),
    capacity: capacity === null ? 'n' : 'y',
  });
  return null;
}

function filesShown(): string {
  const files = getFileOpsCapabilities();
  if (!files.createPage) return 'view-only';
  if (fileOpsWaitForSetup()) return 'setting-up';
  return files.createFolder ? 'all' : 'unexpected';
}

function enter(inputs: Inputs): string {
  const provider = inputs.readOnlyProvider === true ? readOnlyProvider : ordinaryProvider;
  const meta = document.createElement('meta');
  meta.name = LAUNCHER_SHELL_META_NAME;
  meta.content = CLOUD_WEB_SHELL_META_CONTENT;
  if (inputs.host !== 'local') {
    document.head.append(meta);
    onTestFinished(() => meta.remove());
  }
  act(() => {
    setBrowserBrainId(null);
    setBrowserBrainId(BRAIN_ID);
    const principal = HINTS[inputs.hint ?? 'editor'];
    if (principal !== null) bindBrowserBrainPrincipal(principal);
    setBrowserBrainEntryAccess(ENTRIES[inputs.entry ?? 'editor']);
    if (inputs.updateRequired === true)
      reportAppUpdateRequired({ source: 'client-outdated', appVersion: '0.1.0' });
    if (inputs.sessionEnded === true) endPageAccountSession();
    setBrainOpenState(OPEN_STATES[inputs.phase ?? 'open']);
    presentPendingBrain(inputs.pendingBrain === true ? BRAIN_ID : null);
    holdDocumentEditsForMove(inputs.moving === true);
  });
  const readings: Reading[] = [];
  render(
    <FileAccessContext
      value={
        inputs.fileView === true
          ? { ...FILE_ACCESS, capabilities: inputs.fileCapabilities ?? FILE_ACCESS.capabilities }
          : null
      }
    >
      <Probe provider={provider} readings={readings} />
    </FileAccessContext>,
  );
  const seen = readings.at(-1);
  if (seen === undefined) throw new Error('the probe did not render');
  return [
    `doc=${seen.doc}`,
    `chrome=${seen.chrome}`,
    `canEdit=${canEditDocument(provider) ? 'y' : 'n'}`,
    `hasEdit=${hasDocumentEditAccess(provider) ? 'y' : 'n'}`,
    `files=${filesShown()}`,
    `capacity=${seen.capacity}`,
  ].join(' ');
}

beforeAll(() => {
  markDocRefusedForStorage('handbook/notes');
});

afterEach(() => {
  cleanup();
  act(() => {
    setBrowserBrainId(null);
    setBrainOpenState(BRAIN_OPEN);
    presentPendingBrain(null);
    holdDocumentEditsForMove(false);
    resetAppUpdateRequiredForTests();
    resetPageAccountForTests();
  });
});

afterAll(() => {
  resetBrainStorageStoreForTests();
});

const BRAIN_EDITOR_FILE = documentCapabilities({
  kind: 'brain_role',
  standing: 'member',
  role: 'editor',
  workspaceReadOnly: false,
}).capabilities;

const EDITS = 'doc=EC chrome=EC canEdit=y hasEdit=y files=all';
const VIEWS = 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only';
const COMMENTS = 'doc=-C chrome=-C canEdit=n hasEdit=n files=view-only';

test.each<{ who: string; inputs: Inputs; answer: string }>([
  { who: 'a Cloud editor', inputs: {}, answer: `${EDITS} capacity=y` },
  {
    who: 'a Cloud editor known only from the entry answer',
    inputs: { hint: 'none' },
    answer: `${EDITS} capacity=n`,
  },
  {
    who: 'a Cloud viewer whose entry answer still says editor',
    inputs: { hint: 'viewer' },
    answer: `${VIEWS} capacity=n`,
  },
  {
    who: 'a Cloud commenter, by the brain reply alone',
    inputs: { entry: 'none', hint: 'commenter' },
    answer: `${COMMENTS} capacity=n`,
  },
  {
    who: 'someone whose Cloud access has not loaded',
    inputs: { entry: 'none', hint: 'none' },
    answer: `${VIEWS} capacity=n`,
  },
  {
    who: 'anyone on a local host, before any answer',
    inputs: { host: 'local', entry: 'none', hint: 'none' },
    answer: `${EDITS} capacity=n`,
  },
  {
    who: 'a viewer on a local host that says so',
    inputs: { host: 'local', entry: 'none', hint: 'viewer' },
    answer: `${VIEWS} capacity=n`,
  },
  { who: 'an editor on a local host', inputs: { host: 'local' }, answer: `${EDITS} capacity=n` },
  {
    who: 'an editor on a local host while the move to Cloud stops its server',
    inputs: { host: 'local', moving: true },
    answer: 'doc=-- chrome=-- canEdit=y hasEdit=y files=all capacity=n',
  },
  {
    who: 'a Cloud editor on a file shared with them to view',
    inputs: { fileView: true },
    answer: 'doc=-- chrome=-- canEdit=y hasEdit=y files=all capacity=y',
  },
  {
    who: 'a Cloud viewer on a shared file their brain role lets them edit',
    inputs: { hint: 'viewer', fileView: true, fileCapabilities: BRAIN_EDITOR_FILE },
    answer: 'doc=-C chrome=-C canEdit=n hasEdit=n files=view-only capacity=n',
  },
  {
    who: 'a Cloud editor on the read-only connection of a shared file their brain role lets them edit',
    inputs: { fileView: true, readOnlyProvider: true, fileCapabilities: BRAIN_EDITOR_FILE },
    answer: 'doc=-C chrome=-C canEdit=n hasEdit=n files=all capacity=y',
  },
  {
    who: 'a Cloud editor on a read-only connection',
    inputs: { readOnlyProvider: true },
    answer: 'doc=-- chrome=EC canEdit=n hasEdit=n files=all capacity=y',
  },
  {
    who: 'a Cloud editor whose app needs an update',
    inputs: { updateRequired: true },
    answer: `${VIEWS} capacity=y`,
  },
  {
    who: 'a Cloud editor whose account session ended',
    inputs: { sessionEnded: true },
    answer: `${VIEWS} capacity=y`,
  },
  {
    who: 'a Cloud editor while the open check runs',
    inputs: { phase: 'checking' },
    answer: 'doc=-C:checking chrome=EC:checking canEdit=n hasEdit=y files=all capacity=y',
  },
  {
    who: 'a Cloud commenter while the open check runs',
    inputs: { hint: 'commenter', phase: 'checking' },
    answer: 'doc=-C:checking chrome=-C:checking canEdit=n hasEdit=n files=view-only capacity=n',
  },
  {
    who: 'a Cloud viewer while the open check runs',
    inputs: { hint: 'viewer', phase: 'checking' },
    answer: 'doc=--:checking chrome=--:checking canEdit=n hasEdit=n files=view-only capacity=n',
  },
  {
    who: 'a Cloud editor after the open check failed',
    inputs: { phase: 'failed' },
    answer: 'doc=-C:failed chrome=EC:failed canEdit=n hasEdit=y files=all capacity=y',
  },
  {
    who: 'a Cloud editor while the brain is set up',
    inputs: { pendingBrain: true },
    answer: 'doc=EC chrome=EC canEdit=y hasEdit=y files=setting-up capacity=y',
  },
  {
    who: 'a Cloud viewer while the brain is set up',
    inputs: { hint: 'viewer', pendingBrain: true },
    answer: `${VIEWS} capacity=n`,
  },
  {
    who: 'a Cloud editor whose app needs an update while the brain is set up',
    inputs: { updateRequired: true, pendingBrain: true },
    answer: `${VIEWS} capacity=y`,
  },
  {
    who: 'a Cloud editor whose account session ended while the brain is set up',
    inputs: { sessionEnded: true, pendingBrain: true },
    answer: `${VIEWS} capacity=y`,
  },
])('$who', ({ inputs, answer }) => {
  expect(enter(inputs)).toBe(answer);
});
