import {
  ALLOWED_AUDIO_MIME_TYPES,
  ALLOWED_IMAGE_MIME_TYPES,
  ALLOWED_PDF_MIME_TYPES,
  ALLOWED_VIDEO_MIME_TYPES,
} from '@inkeep/openknowledge-core/constants/upload';
import { loneFileDigest } from '@inkeep/openknowledge-core/names';
import type { PropDef } from '@inkeep/openknowledge-core/registry/types';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { PageCoverWidget } from '@/components/PageHeaderWidgets';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { sharedExtensions } from '@/editor/extensions/shared';
import {
  assetBytes,
  installOfflineCloudUploadQueue,
  installTestCloudUploadQueue,
  lifecycleCloud,
  testUploadClient,
  uploadRefusal,
} from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  createCloudUploadQueue,
} from '@/editor/image-upload/cloud-upload-queue';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { dynamicActivate } from '@/lib/activate-locale';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import {
  bindBrowserBrainPrincipal,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
} from '@/lib/brain-capabilities';
import {
  brainAnswerFor,
  brainPrincipalOverStorageLimit,
} from '@/lib/brain-role-principal.test-helper';
import { brainScopeFromPath, enterLoneFile, switchBrainScope } from '@/lib/brain-scope';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { toast } from '@/lib/toast';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import type { JsxComponentDescriptor } from '../registry/types.ts';

vi.mock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  const { pageListDouble } = await import('@/components/page-list-double.test-helper');
  const pageList = pageListDouble();
  return { ...actual, usePageList: () => pageList, useOptionalPageList: () => pageList };
});

const { PropPanel } = await import('./PropPanel');
const { getDescriptor } = await import('../registry');

const BRAIN_ID = '12345678-1234-4234-8234-123456789012';
const NOTE = `/projects/${BRAIN_ID}#/docs/note.md`;

function componentWith(props: PropDef[]): JsxComponentDescriptor {
  return {
    name: 'Picture',
    surface: 'canonical',
    displayName: 'Picture',
    hasChildren: false,
    props,
    serialize: () => ({ type: 'paragraph', children: [] }),
    Component: () => null,
    reactNodePropNames: new Set(),
  };
}

const PICTURE = componentWith([
  {
    name: 'src',
    type: 'string',
    required: true,
    defaultValue: '',
    accept: ALLOWED_IMAGE_MIME_TYPES,
  },
]);

beforeEach(() => {
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  toast.clearAll();
  __resetCloudUploadQueueForTests();
  __resetFileOpsCapabilityStoreForTests();
  __resetPageListCacheForTests();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  setBrowserBrainEntryAccess(null);
  Reflect.deleteProperty(window, 'okDesktop');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

test('Enter in any single-line field is done with Properties, and no other key is', async () => {
  const onDismiss = vi.fn();
  renderWithI18n(
    <PropPanel
      descriptor={componentWith([
        { name: 'label', type: 'string', required: false },
        { name: 'width', type: 'string', required: false, cssLengthInput: true },
        { name: 'count', type: 'number', required: false },
        { name: 'src', type: 'string', required: false, accept: ALLOWED_IMAGE_MIME_TYPES },
        { name: 'id', type: 'string', required: false, advanced: true },
      ])}
      values={{ label: 'Tab 1' }}
      onChange={() => {}}
      onDismiss={onDismiss}
    />,
  );
  await userEvent.click(page.getByRole('button', { name: 'Advanced' }));

  const names = ['Label', 'Width', 'Count', 'Src', 'Id'];
  for (const [index, name] of names.entries()) {
    const field = screen.getByLabelText(name);
    field.focus();
    for (const key of ['a', 'Escape', 'ArrowDown']) fireEvent.keyDown(field, { key });
    expect(onDismiss).toHaveBeenCalledTimes(index);
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(onDismiss, name).toHaveBeenCalledTimes(index + 1);
  }
});

test.each<[string, PropDef, string | number, string, string | number, string | number]>([
  [
    'text',
    { name: 'title', type: 'string', required: false },
    'Reading list',
    'XY1',
    'ReaXY1ding list',
    'Books',
  ],
  [
    'size',
    { name: 'width', type: 'string', required: false, cssLengthInput: true, advanced: true },
    '320px',
    '55',
    '32055px',
    '9px',
  ],
  [
    'icon',
    { name: 'icon', type: 'string', required: false, iconPicker: true },
    'my icon',
    'XY1',
    'my XY1icon',
    'a',
  ],
  [
    'color',
    { name: 'color', type: 'string', required: false, colorPicker: true },
    '#F05032',
    '99',
    '#F0995032',
    'red',
  ],
  ['number', { name: 'count', type: 'number', required: false }, 12345, '99', 1239945, 7],
])(
  'what is typed in the middle of a %s stays together until the page has it',
  async (_kind, prop, start, keys, end, later) => {
    const onChange = vi.fn();
    const panel = (value: unknown) => (
      <PropPanel
        descriptor={componentWith([prop])}
        values={{ [prop.name]: value }}
        onChange={onChange}
      />
    );
    const { rerender } = renderWithI18n(panel(start));
    if (prop.advanced) await userEvent.click(page.getByRole('button', { name: /^Advanced/ }));
    const field = page.getByLabelText(new RegExp(`^${prop.name}$`, 'i'));
    await userEvent.click(field);
    await userEvent.keyboard(`{Home}{ArrowRight>3/}${keys}`);
    expect(field.element()).toHaveValue(end);
    expect(onChange).toHaveBeenLastCalledWith(prop.name, end);

    rerender(panel(end));
    rerender(panel(later));
    expect(field.element()).toHaveValue(later);
  },
);

test('a number that begins with a zero for a moment keeps the cursor in front', async () => {
  const onChange = vi.fn();
  const width: PropDef = { name: 'width', type: 'number', required: false };
  const panel = (value: number) => (
    <PropPanel descriptor={componentWith([width])} values={{ width: value }} onChange={onChange} />
  );
  const { rerender } = renderWithI18n(panel(1024));
  const field = page.getByLabelText('Width');
  await userEvent.click(field);
  await userEvent.keyboard('{Home}{Delete}');
  expect(onChange).toHaveBeenLastCalledWith('width', 24);
  rerender(panel(24));

  await userEvent.keyboard('2');
  expect(field.element()).toHaveValue(2024);
  expect(onChange).toHaveBeenLastCalledWith('width', 2024);
});

test('an address field that is left shows the address the page took', async () => {
  const onChange = vi.fn();
  const panel = (src: string) => (
    <PropPanel descriptor={PICTURE} values={{ src }} onChange={onChange} />
  );
  const { rerender } = renderWithI18n(panel('a.png'));
  const field = page.getByLabelText('Src');
  await userEvent.fill(field, 'file:///diagram.png');
  await userEvent.tab();
  expect(onChange).toHaveBeenLastCalledWith('src', 'file:///diagram.png');

  rerender(panel('#'));
  expect(field.element()).toHaveValue('#');
});

test('choosing a value writes it, choosing the unset choice or turning a switch off writes that, and Advanced stays open', async () => {
  const onChange = vi.fn();
  const view = renderWithI18n(
    <PropPanel
      descriptor={getDescriptor('HtmlAlignBlock')}
      values={{ tag: 'div', align: 'right' }}
      onChange={onChange}
    />,
  );
  await userEvent.click(page.getByRole('combobox', { name: 'Align' }));
  await userEvent.click(page.getByRole('option', { name: 'left' }));
  expect(onChange).toHaveBeenLastCalledWith('align', 'left');
  await userEvent.click(page.getByRole('combobox', { name: 'Align' }));
  await userEvent.click(page.getByRole('option', { name: 'None' }));
  expect(onChange).toHaveBeenLastCalledWith('align', undefined);

  view.rerender(
    <PropPanel
      key="Callout"
      descriptor={getDescriptor('Callout')}
      values={{ collapsible: true }}
      onChange={onChange}
    />,
  );
  await userEvent.click(page.getByRole('button', { name: /^Advanced/ }));
  await userEvent.click(page.getByRole('switch', { name: 'Default Open' }));
  expect(onChange).toHaveBeenLastCalledWith('defaultOpen', false);

  view.rerender(
    <PropPanel
      key="Callout again"
      descriptor={getDescriptor('Callout')}
      values={{ collapsible: true }}
      onChange={onChange}
    />,
  );
  await expect.element(page.getByRole('switch', { name: 'Default Open' })).toBeVisible();
});

test('an Embed size that is refused says why, in a region that is there before the message', async () => {
  const embed = (width?: string) => (
    <PropPanel
      descriptor={getDescriptor('Embed')}
      values={{ src: 'https://example.com', width }}
      onChange={() => {}}
    />
  );
  const view = renderWithI18n(embed('calc(100% - 2rem)'));
  await userEvent.click(page.getByRole('button', { name: /^Advanced/ }));
  const field = screen.getByRole('textbox', { name: 'Width' });
  const region = document.getElementById(`${field.id}-error`);
  expect(region).toHaveAttribute('aria-live', 'polite');
  expect(region).toBeEmptyDOMElement();
  expect(field).not.toHaveAttribute('aria-invalid');
  expect(field).not.toHaveAttribute('aria-describedby');

  view.rerender(embed('-42px'));
  expect(document.getElementById(`${field.id}-error`)).toBe(region);
  expect(field).toHaveAttribute('aria-invalid', 'true');
  expect(field).toHaveAccessibleDescription("Width and height can't be negative.");
  view.rerender(embed('abc'));
  expect(field).toHaveAccessibleDescription(/^Enter a number \(e\.g\. 100\), a CSS length/);
  view.rerender(embed());
  expect(field).not.toHaveAttribute('aria-invalid');
});

test('an address that a video, an audio or a picture cannot take is refused in the language of the app', async () => {
  onTestFinished(() => dynamicActivate('en'));
  await dynamicActivate('es');
  const refused = (accept: readonly string[], src: string) => {
    const view = renderWithI18n(
      <PropPanel
        descriptor={componentWith([
          { name: 'src', type: 'string', required: true, defaultValue: '', accept },
        ])}
        values={{ src }}
        onChange={() => {}}
      />,
    );
    const field = screen.getByLabelText('Origen');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    const reason = document.getElementById(`${field.id}-error`)?.textContent;
    view.unmount();
    return reason;
  };

  expect([
    refused(ALLOWED_VIDEO_MIME_TYPES, 'https://'),
    refused(ALLOWED_VIDEO_MIME_TYPES, 'data:video/mp4;base64,AAAA'),
    refused(ALLOWED_VIDEO_MIME_TYPES, 'https://www.youtube.com/@example'),
    refused(ALLOWED_AUDIO_MIME_TYPES, 'https://vimeo.com/123'),
    refused(ALLOWED_IMAGE_MIME_TYPES, 'https://vimeo.com/123'),
    refused(ALLOWED_IMAGE_MIME_TYPES, '/assets/photo'),
    refused(ALLOWED_IMAGE_MIME_TYPES, 'photo.exe'),
  ]).toEqual([
    'No es una URL válida.',
    expect.stringMatching(/^Los campos multimedia no admiten URI de datos\./),
    expect.stringMatching(/^No se reconoce esta URL de YouTube\./),
    expect.stringMatching(/^Las URL de Vimeo no son archivos de audio directos\./),
    expect.stringMatching(/^Las URL de Vimeo no son archivos de imagen directos\./),
    expect.stringMatching(/^Falta la extensión del archivo\. Se admiten: \.png/),
    expect.stringMatching(/^La extensión \.exe no es compatible\. Se admiten: \.png/),
  ]);
});

describe('the upload button', () => {
  const kinds = {
    video: ALLOWED_VIDEO_MIME_TYPES,
    audio: ALLOWED_AUDIO_MIME_TYPES,
    pdf: ALLOWED_PDF_MIME_TYPES,
    image: ALLOWED_IMAGE_MIME_TYPES,
    file: ['*/*'],
  };
  const everyKind = (
    <PropPanel
      descriptor={componentWith([
        ...Object.entries(kinds).map(
          ([name, accept]): PropDef => ({ name, type: 'string', required: true, accept }),
        ),
        { name: 'title', type: 'string', required: false },
      ])}
      values={{ video: 'https://example.com/clip.txt' }}
      onChange={() => {}}
    />
  );
  const offered = () => screen.queryAllByRole('button', { name: 'Upload from computer' });

  test('is there for every kind of file wherever uploads are taken', () => {
    window.history.replaceState(null, '', '/acme/handbook/');
    renderWithI18n(everyKind);
    expect(offered()).toHaveLength(5);
    expect(
      [...document.querySelectorAll('input[type="file"]')].map((input) =>
        input.getAttribute('accept'),
      ),
    ).toEqual(Object.values(kinds).map((accept) => accept.join(',')));
    cleanup();

    window.history.replaceState(null, '', '/');
    renderWithI18n(everyKind);
    expect(offered()).toHaveLength(5);
  });

  test('gives way to the reason on a server that takes no uploads, read out in the order shown', () => {
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: false });
    renderWithI18n(everyKind);

    expect(offered()).toHaveLength(0);
    for (const name of Object.keys(kinds))
      expect(document.getElementById(`prop-${name}`)).toHaveAccessibleDescription(
        /Files can't be uploaded on this server/,
      );
    expect(document.getElementById('prop-video')).toHaveAccessibleDescription(
      /^No matching files\. Files can't be uploaded.* Unsupported extension/,
    );
  });

  test('waits for a brain that is being set up, and no longer promises uploads once the app is too old', () => {
    presentPendingBrain('brain-being-set-up');
    onTestFinished(() => {
      presentPendingBrain(null);
      resetAppUpdateRequiredForTests();
    });
    renderWithI18n(<PropPanel descriptor={PICTURE} values={{}} onChange={() => {}} />);
    const field = document.getElementById('prop-src');
    expect(field).toHaveAccessibleDescription(/Files can be uploaded when setup finishes\./);
    expect(offered()).toHaveLength(0);

    act(() => presentPendingBrain(null));
    expect(offered()).toHaveLength(1);
    expect(field).not.toHaveAccessibleDescription(/uploaded/);

    act(() => {
      presentPendingBrain('brain-being-set-up');
      reportAppUpdateRequired({ source: 'client-outdated', appVersion: undefined });
    });
    expect(field).toHaveAccessibleDescription(/Files can't be uploaded on this server\./);
    expect(offered()).toHaveLength(0);
  });
});

function pickFile(container: ParentNode, name = 'image.png'): void {
  const input = container.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) throw new Error('the upload input did not render');
  const picked = new DataTransfer();
  picked.items.add(new File([assetBytes('png')], name, { type: 'image/png' }));
  input.files = picked.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function countPickerOpenings(): () => number {
  let openings = 0;
  document.querySelector('input[type="file"]')?.addEventListener('click', (event) => {
    openings += 1;
    event.preventDefault();
  });
  return () => openings;
}

describe('a file picked for a page', () => {
  let editor: Editor;
  let changes: unknown[];

  beforeEach(() => {
    changes = [];
    window.history.replaceState(null, '', NOTE);
    publishListedDocuments(['docs/note.md']);
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true });
    editor = new Editor({ element: document.createElement('div'), extensions: sharedExtensions });
    registerEditor('docs/note.md', editor);
  });

  afterEach(() => {
    unregisterEditor('docs/note.md', editor);
    if (!editor.isDestroyed) editor.destroy();
  });

  const showPanel = () =>
    renderWithI18n(
      <>
        <PropPanel
          descriptor={PICTURE}
          values={{}}
          onChange={(_name, value) => changes.push(value)}
        />
        <BaseToaster />
      </>,
    ).container;
  const trigger = () => page.getByRole('button', { name: /upload/i });

  test('is announced while it uploads and while it waits for a connection, and its button keeps the focus and starts no second one', async () => {
    const answered = Promise.withResolvers<void>();
    onTestFinished(() => answered.resolve());
    __resetCloudUploadQueueForTests(
      createCloudUploadQueue({
        client: testUploadClient(async () => {
          await answered.promise;
          throw new TypeError('Failed to fetch');
        }),
        sleep: async () => undefined,
        probeIntervalMs: 60_000,
        connectivity: { isOnline: () => true, onOnline: () => () => undefined },
      }),
    );
    const container = showPanel();
    const openings = countPickerOpenings();
    const status = container.querySelector('[data-prop-upload-status]');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toBeEmptyDOMElement();
    screen.getByRole('button', { name: 'Upload from computer' }).focus();

    pickFile(container);
    await expect.element(trigger()).toHaveAccessibleName('Uploading');
    expect(status).toHaveTextContent('Uploading');
    answered.resolve();
    await expect.element(trigger()).toHaveAccessibleName('Waiting to upload');
    expect(status).toHaveTextContent('Waiting to upload');

    await expect.element(trigger()).toHaveFocus();
    expect(trigger().element()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(trigger(), { force: true });
    expect(openings()).toBe(0);
  });

  test('is still written after the panel closed, once the tab is back online', async () => {
    const offline = installOfflineCloudUploadQueue(lifecycleCloud({ folder: 'docs' }).fetch);
    pickFile(showPanel());
    await expect.element(trigger()).toHaveAccessibleName('Waiting to upload');

    cleanup();
    offline.goOnline();

    await expect.poll(() => changes).toEqual(['/docs/image.png']);
  });

  async function pickOffline(): Promise<void> {
    installOfflineCloudUploadQueue(lifecycleCloud({ folder: 'docs' }).fetch);
    pickFile(showPanel());
    await expect.element(trigger()).toHaveAccessibleName('Waiting to upload');
  }

  test('is dropped without a notice when its brain is left', async () => {
    await pickOffline();

    switchBrainScope(brainScopeFromPath('/projects/87654321-4321-4321-8321-210987654321'));

    await expect.element(trigger()).toHaveAccessibleName('Upload from computer');
    expect(shownNotices()).toEqual([]);
  });

  test('is cancelled with a notice when its page closes', async () => {
    await pickOffline();

    editor.destroy();

    await expect.poll(shownNotices).toEqual([
      {
        type: 'warning',
        title: 'Upload of image.png was cancelled because you left the page.',
        description: null,
      },
    ]);
    expect(changes).toEqual([]);
  });

  const OUT_OF_STORAGE = {
    type: 'error',
    title: 'This workspace is out of storage',
    description:
      "New assets can't be uploaded until there's room for them. Delete assets you no longer need, or upgrade the workspace plan.",
  };
  const LASTING = [[expect.objectContaining({ lifetime: { kind: 'until-closed' } })]];

  test('is not asked for in a workspace that is out of storage, which says so', async () => {
    const shown = vi.spyOn(toast, 'show');
    const principal = brainPrincipalOverStorageLimit('editor', 'assetStorage');
    const reread = vi.fn(async (_input: RequestInfo | URL) =>
      Response.json(brainAnswerFor(BRAIN_ID, principal)),
    );
    vi.stubGlobal('fetch', reread);
    setBrowserBrainId(BRAIN_ID);
    bindBrowserBrainPrincipal(principal);
    showPanel();
    const openings = countPickerOpenings();

    await userEvent.click(trigger());
    await vi.waitFor(() => expect(reread).toHaveBeenCalledOnce());

    expect(openings()).toBe(0);
    await expect.poll(shownNotices).toEqual([OUT_OF_STORAGE]);
    expect(shown.mock.calls).toEqual(LASTING);
  });

  test('that the cloud refuses for storage shows the same notice, and can be picked again', async () => {
    const shown = vi.spyOn(toast, 'show');
    installTestCloudUploadQueue();
    publishListedDocuments(['docs/note.md']);
    const refusal = () =>
      uploadRefusal('urn:openknowledge:error:storage-limit-reached', {
        reason: 'storage_limit_reached',
      });
    vi.stubGlobal('fetch', lifecycleCloud({ refuseCreate: refusal }).fetch);

    const container = showPanel();
    pickFile(container);

    await expect.poll(shownNotices).toEqual([OUT_OF_STORAGE]);
    expect(shown.mock.calls).toEqual(LASTING);
    await expect.element(trigger()).toHaveAccessibleName('Upload from computer');
    expect(container.querySelector('input[type="file"]')).toHaveValue('');
  });
});

test.each<[string, (onChange: (...change: unknown[]) => void) => ReactNode]>([
  ['cover', (onChange) => <PageCoverWidget keyName="cover" value="" onCommit={onChange} />],
  [
    'property',
    (onChange) => <PropPanel descriptor={PICTURE} values={{ src: '' }} onChange={onChange} />,
  ],
])(
  'the %s picker of a note opened on its own on the desktop says to open the folder and uploads nothing',
  async (_picker, show) => {
    const path = '/Users/someone/Desktop/notes.md';
    const fetched = vi.spyOn(globalThis, 'fetch');
    const onChange = vi.fn();
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: { windowKind: 'lone-file' },
    });
    enterLoneFile(
      { origin: 'http://127.0.0.1:4310', documentName: 'notes', fileName: 'notes.md', path },
      await loneFileDigest(path),
    );
    const { container } = renderWithI18n(
      <SingleFileModeProvider>
        {show(onChange)}
        <BaseToaster />
      </SingleFileModeProvider>,
    );

    pickFile(container, 'photo.png');

    await expect
      .element(page.getByText('Close this preview, then open the folder to upload files').first())
      .toBeVisible();
    expect(fetched).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  },
);

expectPageListDoublesToConform('useOptionalPageList', 'usePageList');

test.each(['GFMCallout', 'Callout'])(
  '%s shows translated choices and writes the Markdown type',
  async (name) => {
    onTestFinished(() => dynamicActivate('en'));
    await dynamicActivate('fr');
    const onChange = vi.fn();
    renderWithI18n(
      <PropPanel
        descriptor={getDescriptor(name)}
        values={{ type: 'warning', title: 'Tree' }}
        onChange={onChange}
      />,
    );
    expect(screen.getByLabelText('Titre')).toHaveValue('Tree');
    await page.getByRole('button', { name: /^Avancé/ }).click();
    await expect.element(page.getByRole('switch', { name: 'Repliable' })).toBeVisible();
    const type = page.getByRole('combobox', { name: 'Type' });
    await expect.element(type).toHaveTextContent('Avertissement');
    await type.click();
    await page.getByRole('option', { name: 'Prudence' }).click();
    expect(onChange).toHaveBeenCalledWith('type', 'caution');
  },
);
