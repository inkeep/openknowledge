import { ProblemDetailsSchema } from '@inkeep/openknowledge-core';
import { STORAGE_LIMIT_REACHED_MESSAGES } from '@inkeep/openknowledge-core/cloud-constants';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import type { EntitlementLimitName } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { installShellClients } from '@/cloud-web/shell-data';
import { NewItemDialog } from '@/components/NewItemDialog';
import { PageCoverWidget } from '@/components/PageHeaderWidgets';
import { PageListProvider } from '@/components/PageListContext';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { documentIndexOf } from '@/editor/document-index';
import { assetBytes } from '@/editor/image-upload/cloud-lifecycle.test-helper';
import { uploadProblemCopy } from '@/editor/image-upload/upload-failure';
import { toastUploadFailure } from '@/editor/image-upload/upload-refusal-copy';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import {
  bindBrowserBrainPrincipal,
  setBrowserBrainId,
  setControlPlaneLinks,
} from '@/lib/brain-capabilities';
import {
  brainAnswerFor,
  brainPrincipalFor,
  brainPrincipalOverStorageLimit,
} from '@/lib/brain-role-principal.test-helper';
import { enterBrain, getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { pageCloudServer } from '@/lib/data/clients/web-clients';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { toast as okToast } from '@/lib/toast';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { expectNewPageAt } from '@/test-utils/opened-page.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const WORKSPACE_ID = '7d3c2a10-5b1e-4f2a-9c8d-0e1f2a3b4c5d';
const BRAIN_ID = '12345678-1234-4234-8234-123456789012';
const BRAIN_PATH = `/projects/${BRAIN_ID}/`;

function assetUploadRefusal() {
  return ProblemDetailsSchema.parse({
    type: 'urn:openknowledge:error:storage-limit-reached',
    title: STORAGE_LIMIT_REACHED_MESSAGES.assetStorage,
    status: 507,
  });
}

function mount() {
  renderWithI18n(<BaseToaster />);
}

const ASSETS_REFUSED =
  "New assets can't be uploaded until there's room for them. Delete assets you no longer need, or upgrade the workspace plan.";
const DOCUMENTS_REFUSED =
  "New documents can't be added until there's room for them. Delete documents you no longer need, or upgrade the workspace plan.";

const refusalCard = page
  .getByRole('region', { name: 'Notifications', exact: true })
  .getByRole('dialog', { name: 'This workspace is out of storage' });

let scopeBefore = getBrainScope();
let runnerUrl = location.href;

beforeEach(() => {
  scopeBefore = getBrainScope();
  runnerUrl = location.href;
  history.replaceState(history.state, '', BRAIN_PATH);
  setControlPlaneLinks({
    workspaceId: WORKSPACE_ID,
    signOutUrl: '/auth/sign-out',
    loginUrl: '/login',
  });
});

afterEach(() => {
  act(() => switchBrainScope(scopeBefore));
  act(() => okToast.clearAll());
  cleanup();
  setControlPlaneLinks(null);
  history.replaceState(history.state, '', runnerUrl);
});

describe('an upload refused because the workspace is out of storage for assets', () => {
  test('shows an error notice that says to delete assets or upgrade, with See storage', async ({
    task,
  }) => {
    const deadline = performance.now() + task.timeout;
    mount();
    act(() => toastUploadFailure(uploadProblemCopy(assetUploadRefusal(), 'photo.png')));

    const card = refusalCard;
    await expect.element(card).toHaveAccessibleDescription(ASSETS_REFUSED);
    expect(card.element()).toHaveAttribute('data-type', 'error');
    const link = card.getByRole('link', { name: 'See storage' });
    const href = `${location.origin}/~/workspaces/${WORKSPACE_ID}/settings/storage`;
    expect(link.element()).toHaveAttribute('href', href);
    expect(link.element()).toHaveAttribute('target', '_blank');
    expect(link.element()).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link.element()).toHaveAccessibleDescription('Opens in a new tab');
    await expectNewPageAt(href, () => link.click(), deadline);
    await expect.element(card).not.toBeInTheDocument();
  });

  test('on desktop, See storage opens the storage settings in the browser and closes the notice, even when the brain changes meanwhile', async () => {
    const bridge = installDesktopBridgeStandIn({
      windowKind: 'main',
      answers: {
        openExternal: () => switchBrainScope(getBrainScope()),
      },
    });
    enterBrain({
      name: 'Design',
      brain: {
        host: 'cloud',
        account: {
          server: parseCloudServer('https://cloud.example') ?? expect.unreachable(),
          accountId: 'reader',
        },
        workspaceId: WORKSPACE_ID,
        brainId: parseCloudBrainId(BRAIN_ID) ?? expect.unreachable(),
      },
    });
    mount();
    act(() => toastUploadFailure(uploadProblemCopy(assetUploadRefusal(), 'photo.png')));
    const link = refusalCard.getByRole('link', { name: 'See storage' });
    await expect.element(link).toHaveAccessibleDescription('Opens in your browser');
    const href = `https://cloud.example/~/workspaces/${WORKSPACE_ID}/settings/storage`;
    expect(link.element()).toHaveAttribute('href', href);
    await link.click();
    expect(bridge.requests.openExternal).toEqual([href]);
    await expect.element(link).not.toBeInTheDocument();
  });

  test('keeps its notice, with a close button, until it is closed', async () => {
    await commands.parkPointerOutsideViewport();
    window.focus();
    mount();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    await act(async () => toastUploadFailure(uploadProblemCopy(assetUploadRefusal(), 'photo.png')));
    expect(refusalCard.element()).toBeVisible();
    act(() => {
      okToast.show({ title: 'Reading time control' });
    });
    expect(shownNotices().map(({ title }) => title)).toContain('Reading time control');
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    const remaining = shownNotices().map(({ title }) => title);
    expect(remaining).not.toContain('Reading time control');
    expect(remaining).toContain('This workspace is out of storage');

    vi.useRealTimers();
    await refusalCard.getByRole('button', { name: 'Close toast' }).click();
    await expect.element(refusalCard).not.toBeInTheDocument();
  });
});

describe('an action Cloud refuses for storage', () => {
  const ACCOUNT_ID = 'reader';
  const MEMBER_PATH = `/v1/brains/${BRAIN_ID}`;

  function openBrainRefusing(limit: EntitlementLimitName, endpoint: 'documents' | 'uploads') {
    installShellClients();
    setBrainRuntime(true);
    setBrowserBrainId(BRAIN_ID);
    enterBrain({
      name: 'Project',
      brain: {
        host: 'cloud',
        account: { server: pageCloudServer(), accountId: ACCOUNT_ID },
        workspaceId: WORKSPACE_ID,
        brainId: parseCloudBrainId(BRAIN_ID) ?? expect.unreachable(),
      },
    });
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', ACCOUNT_ID));
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (request.method === 'POST' && pathname.endsWith(`${MEMBER_PATH}/${endpoint}`))
        return publicApiError(507, 'STORAGE_LIMIT_REACHED', STORAGE_LIMIT_REACHED_MESSAGES[limit]);
      if (request.method === 'GET' && pathname.endsWith(MEMBER_PATH))
        return Response.json(
          brainAnswerFor(BRAIN_ID, brainPrincipalOverStorageLimit('editor', limit, ACCOUNT_ID)),
        );
      throw new Error(`Unexpected request: ${request.method} ${pathname}`);
    });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    setBrowserBrainId(null);
    setBrainRuntime(false);
  });

  test('a page made in the New file dialog shows the notice that names documents', async () => {
    openBrainRefusing('documentStorage', 'documents');
    mount();
    const dialog = renderWithI18n(
      <PageListProvider enabled={false}>
        <NewItemDialog open onOpenChange={() => dialog.unmount()} kind="file" initialDir="notes" />
      </PageListProvider>,
    );

    await page.getByRole('button', { name: 'Create', exact: true }).click();

    await expect.element(refusalCard).toHaveAccessibleDescription(DOCUMENTS_REFUSED);
  });

  test('a page cover picked from this computer shows the notice that names assets', async () => {
    openBrainRefusing('assetStorage', 'uploads');
    mount();
    history.replaceState(history.state, '', `${BRAIN_PATH}#/notes/plan.md`);
    setPageListCache({
      pages: new Set(['notes/plan.md']),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      documentIndex: documentIndexOf(new Set([storedDocumentPath('notes/plan.md')]), true),
    });
    onTestFinished(__resetPageListCacheForTests);
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true });
    onTestFinished(__resetFileOpsCapabilityStoreForTests);
    const { container } = renderWithI18n(
      <PageCoverWidget keyName="cover" value="" onCommit={() => {}} />,
    );
    const picker = container.querySelector('input[type="file"]');
    if (!(picker instanceof HTMLInputElement)) throw new Error('Cover picker is missing');

    await userEvent.upload(
      picker,
      new File([assetBytes('png')], 'cover.png', { type: 'image/png' }),
    );

    await expect.element(refusalCard).toHaveAccessibleDescription(ASSETS_REFUSED);
  });
});
