import { assetNameShapeRefusalOf } from '@inkeep/openknowledge-core/asset-naming';
import { CLOUD_ASSET_LINK_WAIT_MS } from '@inkeep/openknowledge-core/desktop-bridge';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { Activity, useState } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { sharedExtensions } from '@/editor/extensions/shared';
import {
  assetBytes,
  installOfflineCloudUploadQueue,
  installTestCloudUploadQueue,
  lifecycleCloud,
  TEST_UPLOADS,
  uploadRefusal,
} from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  cloudUploadQueue,
  hasPendingCloudUploads,
} from '@/editor/image-upload/cloud-upload-queue';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import {
  bindBrowserBrainPrincipal,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
} from '@/lib/brain-capabilities';
import { brainPrincipalOverStorageLimit } from '@/lib/brain-role-principal.test-helper';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  answerAsAnEmptyCloudBrain,
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { toast } from '@/lib/toast';
import { workspaceStorageRefusalMessage } from '@/lib/workspace-storage-refusal';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { PageCoverWidget, PageIconWidget } from './PageHeaderWidgets';

withAppStylesheet();

afterEach(cleanup);

function coverPicker(): HTMLInputElement {
  const input = document.querySelector('input[type="file"]');
  expect.assert(input instanceof HTMLInputElement);
  return input;
}

function pick(fileName = 'cover.png'): void {
  const input = coverPicker();
  const picked = new DataTransfer();
  picked.items.add(new File([assetBytes('png')], fileName, { type: 'image/png' }));
  input.files = picked.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function countPickerOpenings(): () => number {
  let openings = 0;
  coverPicker().addEventListener('click', (event) => {
    openings += 1;
    event.preventDefault();
  });
  return () => openings;
}

const button = (name: string) => screen.getByRole('button', { name });

describe('a cover picked on a web page', () => {
  let previousUrl = '';
  let openPage: Editor;

  beforeEach(() => {
    previousUrl = window.location.href;
    window.history.replaceState(
      null,
      '',
      '/projects/12345678-1234-4234-8234-123456789012#/docs/note.md',
    );
    publishListedDocuments(['docs/note.md']);
    setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true });
    openPage = new Editor({ element: document.createElement('div'), extensions: sharedExtensions });
    registerEditor('docs/note.md', openPage);
  });

  afterEach(async () => {
    cleanup();
    unregisterEditor('docs/note.md', openPage);
    const cancelledOnLeave = hasPendingCloudUploads() ? vi.spyOn(toast, 'show') : undefined;
    if (!openPage.isDestroyed) openPage.destroy();
    try {
      if (cancelledOnLeave !== undefined)
        await vi.waitFor(() =>
          expect(cancelledOnLeave).toHaveBeenCalledWith(
            expect.objectContaining({ tone: 'warning' }),
          ),
        );
    } finally {
      toast.clearAll();
      __resetCloudUploadQueueForTests();
      __resetFileOpsCapabilityStoreForTests();
      __resetPageListCacheForTests();
      window.history.replaceState(null, '', previousUrl);
      setBrowserBrainEntryAccess(null);
      setBrowserBrainId(null);
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  const jobPhases = () => [...cloudUploadQueue().jobs().values()].map((job) => job.phase.kind);

  async function untilWaiting(): Promise<void> {
    await expect.poll(jobPhases).toEqual(['waiting']);
    await expect
      .poll(() => screen.queryByTestId('page-cover-waiting')?.textContent)
      .toBe('Waiting to upload');
  }

  test.for(['Upload cover', 'Replace cover'])(
    '%s opens the file picker and keeps the focus while the upload it started waits, when neither button starts another',
    async (name) => {
      installOfflineCloudUploadQueue(lifecycleCloud({ folder: 'docs' }).fetch);
      renderWithI18n(<PageCoverWidget keyName="cover" value="" onCommit={vi.fn()} />);
      const pickerOpenings = countPickerOpenings();
      const started = button(name);
      await userEvent.click(started);
      expect(pickerOpenings()).toBe(1);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(document.activeElement).toBe(started);

      pick();
      await untilWaiting();

      expect(document.activeElement).toBe(started);
      for (const control of [button('Uploading cover'), button('Replace cover')]) {
        expect(control.getAttribute('aria-disabled')).toBe('true');
        await userEvent.click(control, { force: true });
      }
      expect(pickerOpenings()).toBe(1);
      expect(jobPhases()).toEqual(['waiting']);
    },
  );

  test.for([
    ['a cloud brain', '/acme/knowledge-base'],
    ['a local brain', '/'],
  ] as const)('a cover picked in %s is sent for its page and saved', async ([, pathname]) => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    window.history.replaceState(null, '', `${pathname}#/docs/note.md`);
    const cloud = lifecycleCloud({ folder: 'assets' });
    vi.stubGlobal('fetch', cloud.fetch);
    installTestCloudUploadQueue();
    publishListedDocuments(['docs/note.md']);
    const onCommit = vi.fn();
    renderWithI18n(<PageCoverWidget keyName="cover" value="" onCommit={onCommit} />);

    pick();

    await expect.poll(() => onCommit.mock.calls.map(([url]) => url)).toEqual(['/assets/cover.png']);
    expect(cloud.routes).toEqual([
      `POST ${TEST_UPLOADS}`,
      `PUT ${TEST_UPLOADS}/u1/parts/1`,
      `POST ${TEST_UPLOADS}/u1/complete`,
    ]);
    expect(cloud.createBodies[0]).toMatchObject({
      target: { kind: 'new', name: 'cover.png', parentDocumentPath: 'docs/note.md' },
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('a cover picked offline announces that it waits, sends nothing, and is saved once the tab is back online', async () => {
    const cloud = lifecycleCloud({ folder: 'docs' });
    const { goOnline } = installOfflineCloudUploadQueue(cloud.fetch);
    const onCommit = vi.fn();
    renderWithI18n(<PageCoverWidget keyName="cover" value="" onCommit={onCommit} />);
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('');

    pick();
    await untilWaiting();
    expect(screen.getByRole('status')).toBe(status);
    expect(status).toBeVisible();
    expect(status.textContent).toBe('Waiting to upload');
    expect(
      screen.queryByRole('button', {
        name: /try again|retry|reveal|show in folder|open containing folder/i,
      }),
    ).toBeNull();
    expect(cloud.routes).toEqual([]);

    goOnline();

    await expect.poll(() => onCommit.mock.calls.map(([url]) => url)).toEqual(['/docs/cover.png']);
    await expect.poll(() => status.textContent).toBe('');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('a cover still waiting when its page is switched away is saved once the tab is back online', async () => {
    const { goOnline } = installOfflineCloudUploadQueue(lifecycleCloud({ folder: 'docs' }).fetch);
    const onCommit = vi.fn();
    const inActivity = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <PageCoverWidget keyName="cover" value="" onCommit={onCommit} />
      </Activity>
    );
    const { rerender } = renderWithI18n(inActivity('visible'));
    pick();
    await untilWaiting();

    rerender(inActivity('hidden'));
    act(() => goOnline());

    await expect.poll(() => onCommit.mock.calls.map(([url]) => url)).toEqual(['/docs/cover.png']);
    rerender(inActivity('visible'));
    expect(screen.queryByTestId('page-cover-waiting')).toBeNull();
  });

  test('a server that takes no uploads says why from the button, and a file chosen anyway is neither sent nor saved', async () => {
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: false });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const onCommit = vi.fn();
    const cover = <PageCoverWidget keyName="cover" value="" onCommit={onCommit} />;
    renderWithI18n(cover);
    const pickerOpenings = countPickerOpenings();
    const refused = "Cover images can't be uploaded on this server.";

    await userEvent.click(button('Upload cover'));
    expect(pickerOpenings()).toBe(0);
    expect(screen.getByRole('alert').textContent).toBe(refused);

    cleanup();
    renderWithI18n(cover);
    pick();
    expect((await screen.findByRole('alert')).textContent).toBe(refused);
    expect(fetch).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
  });

  test('the cover upload button, while the workspace is out of storage for assets, says so and opens no file picker', async () => {
    renderWithI18n(<BaseToaster />);
    const principal = brainPrincipalOverStorageLimit('editor', 'assetStorage');
    const reread = vi.fn(async (_input: RequestInfo | URL) => Response.json(principal));
    vi.stubGlobal('fetch', reread);
    setBrowserBrainId('12345678-1234-4234-8234-123456789012');
    bindBrowserBrainPrincipal(principal);
    renderWithI18n(<PageCoverWidget keyName="cover" value="" onCommit={vi.fn()} />);
    const pickerOpenings = countPickerOpenings();

    await userEvent.click(button('Upload cover'));
    await vi.waitFor(() => expect(reread).toHaveBeenCalledOnce());

    expect(pickerOpenings()).toBe(0);
    await vi.waitFor(() =>
      expect(shownNotices().map(({ type, title }) => ({ type, title }))).toEqual([
        { type: 'error', title: 'This workspace is out of storage' },
      ]),
    );
  });

  test('a cover refused for storage is announced by the notice, and by its own line while that notice is still open', async () => {
    renderWithI18n(<BaseToaster />);
    const cloud = lifecycleCloud({
      refuseCreate: () =>
        uploadRefusal('urn:openknowledge:error:storage-limit-reached', {
          reason: 'storage_limit_reached',
        }),
    });
    installOfflineCloudUploadQueue(cloud.fetch).goOnline();
    const { container } = renderWithI18n(
      <PageCoverWidget keyName="cover" value="" onCommit={vi.fn()} />,
    );
    const cover = page.elementLocator(container);
    const line = cover.getByText(workspaceStorageRefusalMessage('assetStorage'));

    pick();

    await expect
      .element(page.getByRole('dialog', { name: 'This workspace is out of storage' }))
      .toBeVisible();
    await expect.element(line).toBeVisible();
    expect(line.element().closest('[role="alert"], [role="status"], [aria-live]')).toBeNull();

    pick();

    await expect
      .element(cover.getByRole('alert'))
      .toMatchTextContent(workspaceStorageRefusalMessage('assetStorage'));
    expect(shownNotices()).toHaveLength(1);
  });

  test('a cover refusal shows where the filename with a trailing space ends', async () => {
    window.history.replaceState(null, '', '/#/docs/note.md');
    const fileName = 'cover.png ';
    expect(assetNameShapeRefusalOf(fileName, 'posix')).toBe('trailing-space');
    const cloud = lifecycleCloud({
      refuseCreate: () =>
        uploadRefusal('urn:openknowledge:error:asset-name-refused', {
          nameReason: 'trailing_space',
        }),
    });
    vi.stubGlobal('fetch', cloud.fetch);
    installTestCloudUploadQueue();
    publishListedDocuments(['docs/note.md']);
    renderWithI18n(<PageCoverWidget keyName="cover" value="" onCommit={vi.fn()} />);

    pick(fileName);

    expect((await screen.findByRole('alert')).innerText).toBe(
      '“cover.png ” ends in a space, which a file name cannot. Rename the file and add it again.',
    );
    expect(cloud.createBodies[0]?.target).toMatchObject({ kind: 'new', name: fileName });
  });
});

describe('a cover in a Brain that is being set up', () => {
  const HELD = 'Files can be uploaded when setup finishes.';

  beforeEach(() => {
    presentPendingBrain('brain-being-set-up');
    onTestFinished(() => {
      presentPendingBrain(null);
      resetAppUpdateRequiredForTests();
      __resetFileOpsCapabilityStoreForTests();
    });
  });

  test('says uploads wait for setup without an error, and the note goes when setup finishes', async () => {
    renderWithI18n(<PageCoverWidget keyName="cover" value="" onCommit={vi.fn()} />);

    expect(screen.getByText(HELD)).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'cover value' })).toHaveAccessibleDescription(HELD);
    const pickerOpenings = countPickerOpenings();
    const controls = [button('Upload cover'), button('Replace cover')];
    for (const control of controls) {
      expect(control.getAttribute('aria-disabled')).toBe('true');
      expect(control).toHaveAccessibleDescription(HELD);
      expect(getComputedStyle(control).opacity).toBe('0.5');
      await userEvent.click(control, { force: true });
    }
    expect(pickerOpenings()).toBe(0);
    expect(screen.queryByRole('alert')).toBeNull();

    act(() => presentPendingBrain(null));
    expect(screen.queryByText(HELD)).toBeNull();
    for (const control of controls) {
      expect(control.getAttribute('aria-disabled')).toBeNull();
      expect(control).not.toHaveAccessibleDescription(HELD);
    }
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('the read-only cover drops the setup note once the app needs an update', () => {
    const cover = (readOnly: boolean) => (
      <PageCoverWidget keyName="cover" value="" onCommit={vi.fn()} readOnly={readOnly} />
    );
    const { rerender } = renderWithI18n(cover(false));
    expect(screen.getByText(HELD)).toBeVisible();

    act(() => reportAppUpdateRequired({ source: 'client-outdated', appVersion: undefined }));
    rerender(cover(true));
    const field = screen.getByRole('textbox', { name: 'cover value' });
    expect(field).toHaveAttribute('readonly');
    expect(screen.queryByText(HELD)).toBeNull();
    expect(field).not.toHaveAccessibleDescription(HELD);
  });
});

describe('a cover whose upload the sync daemon creates', () => {
  const LOCAL = 'docs/image.png';
  const RESERVED = 'docs/pasted-20261005-120000.png';
  const PIXEL_PNG =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

  let host: DesktopCloudHost;
  let commits: string[];
  let refusesCommits: boolean;
  let setCoverElsewhere: (value: string) => void;

  function CoverRow() {
    const [value, setValue] = useState('');
    setCoverElsewhere = setValue;
    return (
      <PageCoverWidget
        keyName="cover"
        value={value}
        onCommit={(next) => {
          commits.push(next);
          if (refusesCommits) return 'refused';
          setValue(next);
          return undefined;
        }}
      />
    );
  }

  const daemonCreatesIt = () =>
    act(async () =>
      host.emit({
        kind: 'created',
        relPath: LOCAL,
        root: 'folder',
        reservedPath: RESERVED,
        uploadId: 'u1',
        deduped: false,
      }),
    );

  async function saveAtTheBudget(): Promise<void> {
    renderWithI18n(<CoverRow />);
    await act(async () => pick('image.png'));
    expect(host.writes.map(({ file }) => file.name)).toEqual(['image.png']);
    expect(commits).toEqual([]);
    await act(() => vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS));
    expect(commits).toEqual([`/${LOCAL}`]);
  }

  beforeEach(() => {
    commits = [];
    refusesCommits = false;
    const previousUrl = window.location.href;
    window.history.replaceState(window.history.state, '', '#/docs/note.md');
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true });
    host = installDesktopCloudHost({
      bound: true,
      endpoint: answerAsAnEmptyCloudBrain(createLocalEndpointStandIn(), () => PIXEL_PNG),
    });
    host.answer({ ok: true, path: LOCAL, deduped: false });
    publishListedDocuments(['docs/note.md']);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
      host.uninstall();
      __resetFileOpsCapabilityStoreForTests();
      __resetPageListCacheForTests();
      window.history.replaceState(window.history.state, '', previousUrl);
    });
  });

  test('is saved once, under the reserved path, when the daemon creates it in time', async () => {
    renderWithI18n(<CoverRow />);
    await act(async () => pick('image.png'));

    await daemonCreatesIt();

    expect(commits).toEqual([`/${RESERVED}`]);
  });

  test('is updated to the reserved path when the daemon creates it later', async () => {
    await saveAtTheBudget();

    await daemonCreatesIt();

    expect(commits).toEqual([`/${LOCAL}`, `/${RESERVED}`]);
    expect(screen.getByRole('textbox', { name: 'cover value' })).toHaveValue(`/${RESERVED}`);
  });

  test('is left alone when the cover was changed meanwhile', async () => {
    await saveAtTheBudget();
    const otherCover = new URL('/app-icon-192.png', window.location.origin).href;
    act(() => setCoverElsewhere(otherCover));

    await daemonCreatesIt();

    expect(commits).toEqual([`/${LOCAL}`]);
    expect(screen.getByRole('textbox', { name: 'cover value' })).toHaveValue(otherCover);
  });

  test('is no longer followed once saving it was refused', async () => {
    refusesCommits = true;
    await saveAtTheBudget();
    refusesCommits = false;

    await daemonCreatesIt();

    expect(commits).toEqual([`/${LOCAL}`]);
  });

  test('is no longer followed once the property row is gone', async () => {
    await saveAtTheBudget();
    cleanup();

    await daemonCreatesIt();

    expect(commits).toEqual([`/${LOCAL}`]);
  });
});

describe('the text field of a page icon or cover', () => {
  type Field =
    | readonly ['icon', typeof PageIconWidget]
    | readonly ['cover', typeof PageCoverWidget];
  const COVER: Field = ['cover', PageCoverWidget];
  const FIELDS: readonly Field[] = [['icon', PageIconWidget], COVER];

  function renderField([keyName, Widget]: Field, value: string) {
    const commits: string[] = [];
    const shown = (next: string) => (
      <>
        <Widget keyName={keyName} value={next} onCommit={(typed) => commits.push(typed)} />
        <Button type="button">Elsewhere</Button>
      </>
    );
    const { rerender } = renderWithI18n(shown(value));
    return {
      commits,
      input: page.getByRole('textbox', { name: `${keyName} value` }),
      arrives: (next: string) => rerender(shown(next)),
    };
  }

  test.for(FIELDS)(
    'the %s field shows a value that arrives while it has the focus, and leaving it untouched saves nothing',
    async (field) => {
      const { commits, input, arrives } = renderField(field, 'one');
      await userEvent.click(input);
      arrives('two');
      await userEvent.click(page.getByRole('button', { name: 'Elsewhere' }));

      await expect.element(input).toHaveValue('two');
      expect(commits).toEqual([]);
    },
  );

  test.for(FIELDS)('Enter saves the typed %s once', async (field) => {
    const { commits, input } = renderField(field, '');
    await userEvent.fill(input, 'one');
    await userEvent.keyboard('{Enter}');

    await expect.element(input).not.toHaveFocus();
    expect(commits).toEqual(['one']);
  });

  test('Escape drops what was typed', async () => {
    const { commits, input } = renderField(COVER, 'one');
    await userEvent.fill(input, 'something else');
    await userEvent.keyboard('{Escape}');

    await expect.element(input).toHaveValue('one');
    expect(commits).toEqual([]);
  });

  test('Enter and Escape that belong to an input method leave the field open', async () => {
    const { commits, input } = renderField(COVER, '');
    await userEvent.fill(input, 'にほん');
    for (const key of ['Enter', 'Escape']) {
      fireEvent.keyDown(input.element(), { key, isComposing: true });
      await expect.element(input).toHaveFocus();
      await expect.element(input).toHaveValue('にほん');
    }
    expect(commits).toEqual([]);
  });
});
