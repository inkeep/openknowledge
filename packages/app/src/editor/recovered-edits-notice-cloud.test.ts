import { afterEach, expect, test, vi } from 'vitest';
import { brainCapabilities } from '../lib/brain-capabilities';
import { toast as noticeToast } from '../lib/toast';
import { __resetPageListCacheForTests, setPageListCache } from './page-list-cache';
import {
  type RecoveredEditToastProps,
  shownRecoveredEditToast,
} from './recovered-edit-toast.test-helper';
import type { RecoveredEdit, RecoveredEditReason } from './recovered-edits';
import { showRecoveredEdit } from './recovered-edits-notice';
import { cloudBrainScope } from './stored-names.test-helper';

const CLOUD_BRAIN_PATH = '/projects/5b0c7f9e-2d41-4c8a-9e3f-6a1b2c3d4e5f/';

vi.mock('../lib/brain-capabilities', async (original) => {
  const actual = await original<typeof import('../lib/brain-capabilities')>();
  return {
    ...actual,
    brainCapabilities: (windowLike?: Parameters<typeof actual.brainCapabilities>[0]) =>
      actual.brainCapabilities(windowLike ?? { location: { pathname: CLOUD_BRAIN_PATH } }),
  };
});
vi.mock('../lib/toast', { spy: true });
vi.mock('./recovered-edits-save', () => ({
  saveRecoveredEditAsDocument: vi.fn(),
  ownsRecoveryBrain: vi.fn(() => true),
  recoveryDocumentCreation: vi.fn(() => ({ editorOpenByteLimit: null })),
  subscribeRecoveryDocumentCreation: vi.fn(() => () => {}),
  RecoveryDestinationChangedError: class extends Error {},
}));
vi.mock('../lib/documents-events', () => ({ emitDocumentsChanged: vi.fn() }));
vi.mock('../lib/doc-hash', () => ({
  hashFromDocPath: (path: string) => `#/${path}`,
  navigateToHash: vi.fn(),
}));

const scope = {
  namespace: '5b0c7f9e-2d41-4c8a-9e3f-6a1b2c3d4e5f',
  accountId: 'member-a',
  storageScope: cloudBrainScope('member-a', '5b0c7f9e-2d41-4c8a-9e3f-6a1b2c3d4e5f'),
};

afterEach(() => {
  __resetPageListCacheForTests();
  noticeToast.clearAll();
  vi.clearAllMocks();
});

type ToastProps = RecoveredEditToastProps;

interface Download {
  fileName: string;
  type: string;
  text: string;
}

const shownToast = shownRecoveredEditToast;

async function downloadThrough(props: ToastProps): Promise<Download> {
  const anchors: { download: string }[] = [];
  const blobs: Blob[] = [];
  vi.stubGlobal('document', {
    createElement: () => {
      const anchor = { href: '', download: '', click: () => anchors.push(anchor), remove() {} };
      return anchor;
    },
    body: { appendChild() {} },
  });
  const create = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
    if (blob instanceof Blob) blobs.push(blob);
    return 'blob:recovery-copy';
  });
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  try {
    props.onDownload();
  } finally {
    vi.unstubAllGlobals();
    create.mockRestore();
    revoke.mockRestore();
  }
  expect(anchors).toHaveLength(1);
  expect(blobs).toHaveLength(1);
  const [anchor] = anchors;
  const [blob] = blobs;
  if (!anchor || !blob) throw new Error('the recovery copy was not downloaded');
  return { fileName: anchor.download, type: blob.type, text: await blob.text() };
}

function listTextDocuments(documentPaths: readonly string[]) {
  setPageListCache({
    pages: new Set(documentPaths),
    pageExtensions: new Map(documentPaths.map((documentPath) => [documentPath, ''])),
    filePaths: new Set(),
    assetPaths: new Set(),
    folderPaths: new Set(['notes']),
    pagesBySlug: new Map(),
  });
}

const cases: readonly {
  label: string;
  documentPath: string;
  reason: RecoveredEditReason;
  listedTextDocuments: readonly string[];
  markdown: string;
  download: string;
  offeredAs: 'file' | 'page';
}[] = [
  {
    label: 'config.json deleted and unlisted',
    documentPath: 'notes/config.json',
    reason: 'document-deleted',
    listedTextDocuments: [],
    markdown: '{"a":2}\n',
    download: 'config-unsaved.json',
    offeredAs: 'file',
  },
  {
    label: 'Makefile converted by an older build',
    documentPath: 'notes/Makefile',
    reason: 'document-converted',
    listedTextDocuments: [],
    markdown: 'all:\n\techo hi\n',
    download: 'Makefile-unsaved',
    offeredAs: 'file',
  },
  {
    label: 'Makefile changed, listed as text',
    documentPath: 'notes/Makefile',
    reason: 'document-changed',
    listedTextDocuments: ['notes/Makefile'],
    markdown: 'all:\n\techo changed\n',
    download: 'Makefile-unsaved',
    offeredAs: 'file',
  },
  {
    label: 'a page deleted and unlisted',
    documentPath: 'notes/draft.md',
    reason: 'document-deleted',
    listedTextDocuments: [],
    markdown: '# Draft\n',
    download: 'draft-unsaved.md',
    offeredAs: 'page',
  },
];

test.each(cases)(
  'a cloud recovery copy with no recorded kind is downloaded and offered as one kind: $label',
  async ({ documentPath, reason, listedTextDocuments, markdown, download, offeredAs }) => {
    expect(brainCapabilities().textDocuments).toBe('catalog');
    listTextDocuments(listedTextDocuments);
    const copy: RecoveredEdit = {
      id: crypto.randomUUID(),
      documentPath,
      branch: 'main',
      markdown,
      savedAt: 1,
      reason,
    };
    showRecoveredEdit(scope, copy);
    const props = shownToast(copy.id);
    expect(props.message?.includes('converted')).toBe(reason === 'document-converted');
    expect(props.saveLabel).toBe(offeredAs === 'page' ? 'Save as new document' : undefined);

    const downloaded = await downloadThrough(props);
    expect(downloaded.fileName).toBe(download);
    expect(downloaded.text).toBe(markdown);
    expect(/markdown/.test(downloaded.type)).toBe(offeredAs === 'page');
    expect(typeof props.onSave).toBe(offeredAs === 'page' ? 'function' : 'undefined');
  },
);
