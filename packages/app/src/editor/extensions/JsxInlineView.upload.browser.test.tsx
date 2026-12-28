import { MarkdownManager } from '@inkeep/openknowledge-core';
import { CLOUD_ASSET_LINK_WAIT_MS } from '@inkeep/openknowledge-core/desktop-bridge';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { recordNoticeAttachments } from '@/components/ui/base-toast.test-helper';
import { documentIndexOf } from '@/editor/document-index';
import {
  assetBytes,
  installOfflineCloudUploadQueue,
} from '@/editor/image-upload/cloud-lifecycle.test-helper.ts';
import { __resetCloudUploadQueueForTests } from '@/editor/image-upload/cloud-upload-queue';
import { pageLinkedAssetPaths } from '@/editor/image-upload/page-linked-asset-paths.ts';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  DESKTOP_CLOUD_BRAIN_ID,
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper.ts';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store.ts';
import { toast } from '@/lib/toast';
import { assetIdOf } from '@/test-utils/asset-versions-fetch.test-helper';
import { assetItem } from '@/test-utils/file-items.test-helper';
import { structuredConsoleLines } from '@/test-utils/structured-console.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { dispatchClipboardEvent } from '../clipboard/clipboard-editor.test-helper';
import { setEditorPath } from './doc-context';
import {
  openProperties,
  openPropertyPage,
  pageTab,
  propertiesPanel,
} from './property-page.test-helper';
import { sharedExtensions } from './shared';

vi.mock('@/lib/collaboration-session-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/collaboration-session-context')>()),
  useCollaborationSession: () => null,
}));

const IMAGE_DOC = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'See ' },
        {
          type: 'jsxInline',
          attrs: {
            componentName: 'img',
            sourceRaw: '<img src="" alt="a" />',
            props: { src: '', alt: 'a' },
          },
        },
        { type: 'text', text: ' here.' },
      ],
    },
  ],
};

let host: DesktopCloudHost | null = null;
let editor: Editor | null = null;

const VIDEO_DOC = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'See ' },
        {
          type: 'jsxInline',
          attrs: {
            componentName: 'video',
            sourceRaw: '<video src="" poster="" />',
            props: { src: '', poster: '' },
          },
        },
        { type: 'text', text: ' here.' },
      ],
    },
  ],
};

function Page({ content = IMAGE_DOC }: { content?: object }) {
  editor = useEditor({
    extensions: sharedExtensions,
    editable: true,
    content,
    immediatelyRender: true,
  });
  return <EditorContent editor={editor} />;
}

function imageSrc(): unknown {
  let src: unknown;
  editor?.state.doc.descendants((node) => {
    if (node.type.name === 'jsxInline') src = node.attrs.props?.src;
  });
  return src;
}

function pick(
  container: HTMLElement,
  name: string,
  contents: BlobPart = assetBytes('png'),
  type = 'image/png',
): void {
  const input = container.querySelector('[data-prop-upload-input]');
  if (!(input instanceof HTMLInputElement)) throw new Error('the upload picker is absent');
  const transfer = new DataTransfer();
  transfer.items.add(new File([contents], name, { type }));
  input.files = transfer.files;
  fireEvent.change(input);
}

function answerImages(
  installed: DesktopCloudHost,
  imageLink: string,
  replacement?: () => Promise<void>,
): void {
  installed.endpoint.answerCloud('brains.assets.lookup', async (request) => {
    const path = new URL(request.url).searchParams.get('path') ?? '';
    if (path.endsWith('-green.png')) await replacement?.();
    return assetItem(path, {
      path,
      id: assetIdOf(path),
      contentType: 'image/png',
      size: 1,
      etag: `"${path}"`,
      link: imageLink,
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    });
  });
}

function cloudDesktop(
  imageLink = 'data:image/png;base64,',
  replacement?: () => Promise<void>,
): DesktopCloudHost {
  const installed = installDesktopCloudHost({ bound: true });
  host = installed;
  answerImages(installed, imageLink, replacement);
  installed.answer((call) => ({ ok: true, path: `docs/${call.file.name}`, deduped: false }));
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server:
          parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses'),
        accountId: 'account-a',
      },
      workspaceId: 'workspace-a',
      brainId:
        parseCloudBrainId(DESKTOP_CLOUD_BRAIN_ID) ?? expect.unreachable('the brain id parses'),
    },
    name: 'Cloud notes',
  });
  listOpenNote();
  return installed;
}

function listOpenNote(): void {
  setPageListCache({
    pages: new Set(['docs/note.md']),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(new Set([storedDocumentPath('docs/note.md')]), true),
  });
}

function leased(desktop: DesktopCloudHost, name: string): Promise<void> {
  return vi.waitFor(() => expect(desktop.leases).toContain(`take docs/${name} docs/note.md`));
}

function created(local: string, reserved: string): void {
  host?.emit({
    kind: 'created',
    relPath: local,
    root: 'folder',
    reservedPath: reserved,
    uploadId: local,
    deduped: false,
  });
}

beforeEach(() => {
  window.history.replaceState(null, '', '/#/docs/note.md');
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true });
});

afterEach(async () => {
  localStorage.clear();
  vi.useRealTimers();
  cleanup();
  await vi.waitFor(() => expect(editor?.isDestroyed ?? true).toBe(true));
  host?.uninstall();
  host = null;
  __resetFileOpsCapabilityStoreForTests();
  switchBrainScope({ brainPath: null });
  __resetPageListCacheForTests();
  window.history.replaceState(null, '', '/');
  toast.clearAll();
  vi.restoreAllMocks();
});

async function openInlineProperties(): Promise<void> {
  const gear = await vi.waitFor(() => {
    const found = document.querySelector<HTMLElement>('[data-jsx-inline] [data-jsx-gear]');
    expect(found).not.toBeNull();
    return found as HTMLElement;
  });
  act(() => {
    editor?.commands.setNodeSelection(5);
    gear.click();
  });
  return vi.waitFor(() =>
    expect(document.querySelector('[data-prop-upload-input]')).not.toBeNull(),
  );
}

function unusedNotice(name: string): string {
  return `${name} is not used by this component. To use it, pick it in Properties once it is listed there.`;
}

test('closing Properties keeps the link of an upload that waits for its path', async () => {
  const desktop = cloudDesktop();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const notice = vi.spyOn(toast, 'show');
  renderWithI18n(<Page />);
  await openInlineProperties();
  pick(document.body, 'first.png');
  await leased(desktop, 'first.png');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
  });
  expect(imageSrc()).toBe('/docs/first.png');
  expect(desktop.leases).toEqual(['take docs/first.png docs/note.md']);
  act(() => {
    screen.getByRole('button', { name: 'Done' }).click();
  });
  await vi.waitFor(() => expect(document.querySelector('[data-prop-upload-input]')).toBeNull());
  expect(desktop.leases).toEqual(['take docs/first.png docs/note.md']);

  await openInlineProperties();
  pick(document.body, 'second.png');
  await vi.waitFor(() => expect(desktop.writes.length).toBe(2));
  await act(async () => created('docs/first.png', 'docs/first #1 reserved.png'));
  expect(imageSrc()).toBe('/docs/first %231 reserved.png');
  await act(async () => created('docs/second.png', 'docs/second-reserved.png'));

  expect(imageSrc()).toBe('/docs/second-reserved.png');
  expect(notice).not.toHaveBeenCalled();
});

test('the Desktop file list names a relative poster on a page in a folder named with # by that folder', () => {
  renderWithI18n(
    <Page
      content={{
        ...VIDEO_DOC,
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'See ' },
              {
                type: 'jsxInline',
                attrs: {
                  componentName: 'video',
                  sourceRaw: '<video src="" poster="./thumb.png" />',
                  props: { src: '', poster: './thumb.png' },
                },
              },
            ],
          },
        ],
      }}
    />,
  );
  if (editor !== null) setEditorPath(editor, 'Sprint#2/note');

  expect(editor === null ? [] : pageLinkedAssetPaths(editor)).toContain('Sprint#2/thumb.png');
});

test('a poster on a parsed Callout, which shows no poster, reserves no file name', () => {
  const parsed = new MarkdownManager({ extensions: sharedExtensions }).parse(
    '<Callout poster="./thumb.png">\n\nText\n\n</Callout>\n',
  );
  renderWithI18n(<Page content={parsed} />);
  if (editor !== null) setEditorPath(editor, 'notes/page');

  expect(JSON.stringify(editor?.getJSON())).toContain('"poster":"./thumb.png"');
  expect(editor === null ? null : pageLinkedAssetPaths(editor)).toEqual([]);
});

const OLD_IMAGE = '<img src="/docs/old.png" alt="a" />';

function picture(color: string, width = 480, height = 270) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d') ?? expect.unreachable();
  context.fillStyle = color;
  context.fillRect(0, 0, canvas.width, canvas.height);
  return canvas;
}

async function pickPicture(name: string) {
  const png = await new Promise<Blob>((resolve) =>
    picture('seagreen', 180, 540).toBlob((blob) => resolve(blob ?? expect.unreachable())),
  );
  pick(document.body, name, png);
  return vi.waitFor(() => {
    const preview = document.querySelector<HTMLImageElement>('.ProseMirror img[src^="blob:"]');
    if (!preview?.complete || !preview.naturalWidth)
      throw new Error('No decoded replacement on the node');
    return checkPicture(preview);
  });
}

function checkPicture(image: HTMLImageElement) {
  const context = picture('white').getContext('2d') ?? expect.unreachable();
  context.drawImage(image, 0, 0);
  expect([...context.getImageData(90, 135, 1, 1).data]).toEqual([46, 139, 87, 255]);
  expect(image.checkVisibility({ opacityProperty: true, visibilityProperty: true })).toBe(true);
  const frame = image.closest('[data-clipboard-omit]') ?? expect.unreachable();
  const bounds = image.getBoundingClientRect();
  expect(bounds.height).toBeGreaterThan(80);
  expect(bounds.height).toBeLessThanOrEqual(frame.getBoundingClientRect().height);
  return image.src;
}

function holdWrites(desktop: DesktopCloudHost): (name: string) => Promise<void> {
  const held = new Map<string, () => void>();
  desktop.answer(
    ({ file }) =>
      new Promise((resolve) => {
        held.set(file.name, () => resolve({ ok: true, path: `docs/${file.name}`, deduped: true }));
      }),
  );
  const logged = vi.spyOn(console, 'info');
  const stored = () =>
    structuredConsoleLines(logged).filter(({ event }) => event === 'ok-upload-stored').length;
  return async (name) => {
    const before = stored();
    const end = await vi.waitFor(() => held.get(name) ?? expect.unreachable(`${name} is not held`));
    end();
    await vi.waitFor(() => expect(stored()).toBe(before + 1));
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
  };
}

async function pressDone(): Promise<void> {
  await userEvent.click(page.getByRole('button', { name: 'Done' }));
  await expect.element(propertiesPanel()).not.toBeInTheDocument();
}

test('a queued image keeps its waiting status after Done and announces cancellation on close', async () => {
  listOpenNote();
  installOfflineCloudUploadQueue();
  onTestFinished(() => __resetCloudUploadQueueForTests());
  const { editor } = openPropertyPage('docs/note.md', OLD_IMAGE + '\n');
  const notices = recordNoticeAttachments();
  await openProperties('img');
  await pickPicture('queued.png');
  await pressDone();
  await expect.element(page.getByRole('status', { name: 'Waiting to upload' })).toBeVisible();
  editor.destroy();
  await expect
    .poll(notices)
    .toEqual(['Upload of queued.png was cancelled because you left the page.']);
});

test.each(['undo', 'switch brains', 'destroy editor'])(
  'drops a pending image on %s',
  async (cause) => {
    const finish = holdWrites(cloudDesktop());
    const { editor, saved } = openPropertyPage('docs/note.md', OLD_IMAGE + '\n');
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    if (cause === 'undo')
      editor.commands.insertContentAt(0, {
        type: 'paragraph',
        content: [{ type: 'text', text: 'Draft' }],
      });
    await openProperties('img');
    const url = await pickPicture('green.png');
    await pressDone();
    if (cause === 'undo') editor.commands.undo();
    else if (cause === 'switch brains') switchBrainScope({ brainPath: '/another' });
    else editor.destroy();
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(url));
    await finish('green.png');
    expect(saved()).toBe(OLD_IMAGE + '\n');
  },
);

test.each(['local copy', 'failure', 'no answer'])(
  'a desktop replacement waits for the local file list: %s',
  async (outcome) => {
    const desktop = installDesktopCloudHost({ bound: true });
    host = desktop;
    answerImages(desktop, picture('steelblue').toDataURL());
    listOpenNote();
    const write = Promise.withResolvers<{ ok: true; path: string; deduped: true }>();
    desktop.answer(() => write.promise);
    const { saved } = openPropertyPage('docs/note.md', OLD_IMAGE + '\n');
    const revoked = vi.spyOn(URL, 'revokeObjectURL');
    await screen.findByRole('button', { name: 'Expand image: a' });
    await openProperties('img');
    const url = await pickPicture('waiting.png');
    await pressDone();
    const path = 'docs/waiting.png';
    const pending = Promise.withResolvers<void>();
    onTestFinished(() => pending.resolve());
    const local = picture('seagreen').toDataURL();
    const read = vi.fn(async () => {
      await pending.promise;
      return { prefix: 'data:', files: [{ path, root: 'folder' as const, url: local }] };
    });
    desktop.renderLocally(read);
    desktop.emit({
      kind: 'status',
      relPath: path,
      root: 'folder',
      status: { kind: 'waiting-for-connection' },
    });
    const size = () => {
      const frame =
        document.querySelector<HTMLElement>('img[src^="blob:"]')?.parentElement ??
        expect.unreachable();
      return [frame.offsetWidth, frame.offsetHeight];
    };
    const before = size();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => {
      write.resolve({ ok: true, path, deduped: true });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(saved()).toContain(path);
    expect(read).toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS - 1);
    });
    expect(size()).toEqual(before);
    expect(revoked).not.toHaveBeenCalledWith(url);
    expect(document.querySelector('img[src^="blob:"]')?.getAttribute('src')).toBe(url);
    if (outcome === 'failure') {
      act(() =>
        desktop.emit({
          kind: 'status',
          relPath: path,
          root: 'folder',
          status: { kind: 'held', reason: 'too-large' },
        }),
      );
      expect(screen.getByTestId('asset-upload-failure-reason')).toBeVisible();
    } else if (outcome === 'local copy') {
      await act(async () => {
        pending.resolve();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByAltText('a')).toHaveAttribute('src', local);
    } else {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(screen.getByTestId('asset-upload-placeholder')).toHaveAttribute(
        'data-upload-state',
        'waiting-for-connection',
      );
    }
    vi.useRealTimers();
    await expect.poll(() => revoked.mock.calls.flat()).toContain(url);
  },
);

test.each([
  { start: 'same', peer: null, close: false },
  { start: 'old', peer: 'same', close: false },
  { start: 'same', peer: null, close: true },
  { start: 'old', peer: 'same', close: true },
  { start: 'same', peer: 'other', close: true },
])(
  'the unused notice tracks the last link after leaving: $start, peer=$peer, closed=$close',
  async ({ start, peer, close }) => {
    const finish = holdWrites(cloudDesktop());
    const { PageTab, leave } = pageTab('docs/note.md');
    const linked = (name: string) => `![a](./${name}.png)\n`;
    const { editor, saved, otherWriter } = openPropertyPage(
      'docs/note.md',
      linked(start),
      (content) => <PageTab>{content}</PageTab>,
    );
    const notices = recordNoticeAttachments();
    await openProperties('CommonMarkImage');
    await pickPicture('same.png');
    leave();
    if (peer) otherWriter(linked(peer));
    if (close) editor.destroy();
    await finish('same.png');
    expect(saved()).toBe(linked(peer ?? start));
    await expect.poll(notices).toEqual(peer === 'other' ? [unusedNotice('same.png')] : []);
  },
);

test('a vector upload has no raster preview and still lands on a parked page', async () => {
  const desktop = cloudDesktop();
  const finish = holdWrites(desktop);
  const { PageTab, leave } = pageTab('docs/note.md');
  const { saved } = openPropertyPage('docs/note.md', OLD_IMAGE + '\n', (content) => (
    <PageTab>{content}</PageTab>
  ));
  await openProperties('img');
  const create = vi.spyOn(URL, 'createObjectURL');
  pick(document.body, 'file.svg', '<svg/>', 'image/svg+xml');
  await vi.waitFor(() => expect(desktop.writes).toHaveLength(1));
  expect(create).not.toHaveBeenCalled();
  leave();
  await finish('file.svg');
  expect(saved()).toContain('/docs/file.svg');
});

describe.each([
  { kind: 'block', holding: (image: string) => `Before\n\n${image}\n` },
  { kind: 'inline', holding: (image: string) => `Before\n\nSee **this** ${image} here.\n` },
])('a file picked in the Properties of a $kind image', ({ kind, holding }) => {
  test('shows the picked pixels before the reply without editing the page or its history', async () => {
    const replacement = Promise.withResolvers<void>();
    onTestFinished(() => replacement.resolve());
    const readReplacement = vi.fn(() => replacement.promise);
    const finish = holdWrites(
      cloudDesktop(picture('steelblue', 240, 135).toDataURL(), readReplacement),
    );
    const name = `${kind}-green.png`;
    const original = holding(OLD_IMAGE) + '\n' + OLD_IMAGE + '\n';
    const { PageTab, focusOtherPane } = pageTab('docs/note.md');
    const { editor, saved } = openPropertyPage('docs/note.md', original, (content) => (
      <PageTab>{content}</PageTab>
    ));
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const changes: string[] = [];
    editor.on('update', () => {
      changes.push(saved());
    });
    await expect
      .poll(() => screen.queryAllByRole('button', { name: 'Expand image: a' }).length)
      .toBe(2);
    await openProperties('img');
    const url = await pickPicture(name);
    await pressDone();
    focusOtherPane();
    const status = screen.getByRole('status', { name: 'Uploading' });
    expect(status).toBeVisible();
    const target = status.closest<HTMLElement>('[data-component-name]') ?? expect.unreachable();
    const size = () => {
      const frame = within(target).getByTestId('image-slot');
      return [frame.offsetWidth, frame.offsetHeight];
    };
    const pendingSize = size();
    expect(within(target).queryByRole('button', { name: 'Expand image: a' })).toBeNull();
    expect(editor.view.dom.querySelectorAll('img[src^="blob:"]')).toHaveLength(1);
    expect(saved()).toBe(original);
    expect(editor.can().undo()).toBe(false);
    expect(changes).toEqual([]);
    expect(JSON.stringify(editor.getJSON())).not.toContain('blob:');
    editor.commands.selectAll();
    const copy = new DataTransfer();
    dispatchClipboardEvent(editor, 'copy', copy);
    expect(copy.getData('text/plain')).toContain('old.png');
    for (const type of copy.types) expect(copy.getData(type)).not.toContain('blob:');
    expect(revoke).not.toHaveBeenCalledWith(url);
    await finish(name);
    expect(saved()).toContain(name);
    await expect.poll(() => readReplacement.mock.calls.length).toBeGreaterThan(0);
    expect(editor.view.dom.querySelector('img[src^="blob:"]')?.getAttribute('src')).toBe(url);
    expect(revoke).not.toHaveBeenCalledWith(url);
    expect(size()).toEqual(pendingSize);
    replacement.resolve();
    await expect.poll(() => revoke.mock.calls.flat()).toContain(url);
    expect(changes).toEqual([original.replace('old.png', name)]);
    editor.commands.undo();
    expect(saved()).toBe(original);
    expect(editor.can().undo()).toBe(false);
  });

  test('withdraws the picked image on refusal and keeps the saved image', async () => {
    const desktop = cloudDesktop(picture('steelblue').toDataURL());
    const reply = Promise.withResolvers<{ ok: false; reason: 'too-large'; maxSize: number }>();
    desktop.answer(() => reply.promise);
    const original = holding(OLD_IMAGE);
    const { saved } = openPropertyPage('docs/note.md', original);
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const panel = await openProperties('img');
    const url = await pickPicture('green.png');
    reply.resolve({ ok: false, reason: 'too-large', maxSize: 1 });
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(url));
    await expect.element(panel.getByRole('button', { name: 'Upload from computer' })).toBeVisible();
    expect(saved()).toBe(original);
  });

  test('lands after Done beside the edits made meanwhile, and gives way to a file picked after it', async () => {
    const finishUpload = holdWrites(cloudDesktop());
    const { saved, otherWriter } = openPropertyPage('docs/note.md', holding(OLD_IMAGE));
    const notices = recordNoticeAttachments();

    let panel = await openProperties('img');
    pick(document.body, 'first.png');
    await userEvent.type(panel.getByLabelText('Alt'), ' wide');
    await pressDone();
    otherWriter(saved().replace('Before', 'From a peer'));
    await finishUpload('first.png');

    const withFirst = holding('<img src="/docs/first.png" alt="a wide" />');
    expect(saved()).toBe(withFirst.replace('Before', 'From a peer'));
    await expect.element(propertiesPanel()).not.toBeInTheDocument();

    await openProperties('img');
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const earlier = await pickPicture('earlier.png');
    await pressDone();
    panel = await openProperties('img');
    const newer = await pickPicture('newer.png');
    expect(revoke).toHaveBeenCalledWith(earlier);
    expect(revoke).not.toHaveBeenCalledWith(newer);
    await finishUpload('newer.png');
    await expect.poll(() => revoke.mock.calls.flat()).toContain(newer);
    await finishUpload('earlier.png');

    expect(saved()).toBe(
      withFirst.replace('Before', 'From a peer').replace('first.png', 'newer.png'),
    );
    await expect.element(panel.getByRole('button', { name: 'Upload from computer' })).toBeVisible();

    pick(document.body, 'linked.png');
    await userEvent.fill(panel.getByLabelText('Src'), './linked.png');
    await userEvent.keyboard('{Tab}');
    await finishUpload('linked.png');
    expect(saved()).toContain('<img src="./linked.png" alt="a wide" />');
    await expect.element(panel.getByRole('button', { name: 'Upload from computer' })).toBeVisible();
    expect(notices()).toEqual([]);
  });

  test('leaves the page alone, and says so, once the image was changed or removed', async () => {
    const finishUpload = holdWrites(cloudDesktop());
    const warned = vi.spyOn(console, 'warn');
    const { saved, otherWriter } = openPropertyPage('docs/note.md', holding(OLD_IMAGE));
    const notices = recordNoticeAttachments();

    const described = OLD_IMAGE.replace('"a"', '"From a peer"');
    let panel = await openProperties('img');
    await userEvent.fill(panel.getByLabelText('Src'), '/docs/typed.png');
    otherWriter(holding(described));
    await expect.element(panel).not.toBeInTheDocument();
    expect(saved()).toBe(holding(described));
    await expect.poll(notices).toEqual(['This component changed. Try again.']);

    panel = await openProperties('img');
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const overPeer = await pickPicture('over-a-peer.png');
    await userEvent.fill(panel.getByLabelText('Src'), '/docs/typed.png');
    otherWriter(holding('<img src="/docs/peer.png" alt="a" />'));
    await expect.element(panel).not.toBeInTheDocument();
    expect(revoke).toHaveBeenCalledWith(overPeer);
    await finishUpload('over-a-peer.png');
    expect(saved()).toBe(holding('<img src="/docs/peer.png" alt="a" />'));
    await expect
      .poll(() => notices().slice(1))
      .toEqual(['This component changed. Try again.', unusedNotice('over-a-peer.png')]);

    for (const address of ['/docs/chosen.png', '/docs/peer.png']) {
      panel = await openProperties('img');
      if (address === '/docs/chosen.png') pick(document.body, 'over-a-choice.png');
      await userEvent.fill(panel.getByLabelText('Src'), address);
      await userEvent.keyboard('{Enter}');
      await expect.element(panel).not.toBeInTheDocument();
    }
    await finishUpload('over-a-choice.png');
    expect(saved()).toBe(holding('<img src="/docs/peer.png" alt="a" />'));
    await expect.poll(() => notices().slice(3)).toEqual([unusedNotice('over-a-choice.png')]);

    panel = await openProperties('img');
    const overNothing = await pickPicture('over-nothing.png');
    await userEvent.fill(panel.getByLabelText('Src'), '/docs/typed.png');
    otherWriter('Before\n\nAfter\n');
    await expect.element(panel).not.toBeInTheDocument();
    expect(revoke).toHaveBeenCalledWith(overNothing);
    await finishUpload('over-nothing.png');
    expect(saved()).toBe('Before\n\nAfter\n');
    await expect
      .poll(() => notices().slice(4))
      .toEqual(['This component was removed.', unusedNotice('over-nothing.png')]);
    expect(
      structuredConsoleLines(warned).filter(({ action }) => action === 'edit-properties'),
    ).toEqual(
      kind === 'block' ? [expect.objectContaining({ reason: 'removed', component: 'img' })] : [],
    );
  });
});

test('a Markdown image keeps its written address after a respelling or leaving the page mid-upload', async () => {
  const finishUpload = holdWrites(cloudDesktop());
  const { PageTab, leave, comeBack } = pageTab('docs/note.md');
  const turnTo = (shown: 'note' | 'elsewhere') => {
    window.history.replaceState(null, '', shown === 'note' ? '/#/docs/note.md' : '/#/elsewhere.md');
    if (shown === 'note') comeBack();
    else leave();
  };
  const { saved, otherWriter } = openPropertyPage(
    'docs/note.md',
    'Before\n\n![](./old.png)\n',
    (editorContent) => <PageTab>{editorContent}</PageTab>,
  );
  const notices = recordNoticeAttachments();

  let panel = await openProperties('CommonMarkImage');
  await expect.element(panel.getByLabelText('Src')).toHaveValue('/docs/old.png');
  await userEvent.fill(panel.getByLabelText('Alt'), 'chart');
  await pressDone();
  expect(saved()).toBe('Before\n\n![chart](./old.png)\n');

  panel = await openProperties('CommonMarkImage');
  pick(document.body, 'late.png');
  otherWriter('Before\n\n![chart](/docs/old.png)\n');
  await expect.element(panel).not.toBeInTheDocument();
  await finishUpload('late.png');
  expect(saved()).toBe('Before\n\n![chart](/docs/old.png)\n');
  await expect
    .poll(notices)
    .toEqual(['This component changed. Try again.', unusedNotice('late.png')]);

  panel = await openProperties('CommonMarkImage');
  pick(document.body, 'linked.png');
  otherWriter('Before\n\n![chart](./linked.png)\n');
  await expect.element(panel).not.toBeInTheDocument();
  turnTo('elsewhere');
  await finishUpload('linked.png');
  await expect.poll(() => notices().slice(2)).toEqual(['This component changed. Try again.']);

  turnTo('note');
  await openProperties('CommonMarkImage');
  const revoke = vi.spyOn(URL, 'revokeObjectURL');
  const left = await pickPicture('left.png');
  turnTo('elsewhere');
  expect(revoke).toHaveBeenCalledWith(left);
  await finishUpload('left.png');
  expect(saved()).toBe('Before\n\n![chart](./linked.png)\n');
  await expect.poll(() => notices().slice(3)).toEqual([unusedNotice('left.png')]);
  turnTo('note');

  panel = await openProperties('CommonMarkImage');
  await userEvent.fill(panel.getByLabelText('Src'), 'other.png');
  await pressDone();
  expect(saved()).toBe('Before\n\n![chart](other.png)\n');
});

test.each([
  ['Before <Callout>\nnext</Callout> after.', 'next'],
  ['<Callout>See [guide][ref]</Callout>\n\n[ref]: guide.md\n', 'See guide'],
])('shows the words read with the whole page in %s', async (markdown, shown) => {
  const content = new MarkdownManager({ extensions: sharedExtensions }).parse(markdown);
  renderWithI18n(<Page content={content} />);
  await expect.element(page.getByText(shown, { exact: true })).toBeVisible();
});
