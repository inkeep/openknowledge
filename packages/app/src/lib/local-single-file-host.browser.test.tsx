import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { fetchApiConfig, readSharedApiConfig } from '@/lib/api-config';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { emitDocPersisted } from '@/lib/documents-events';
import {
  holdUnwrittenFile,
  type LocalSingleFileHost,
  readLocalSingleFileHost,
  setServedSingleFile,
  useLocalSingleFileHost,
} from '@/lib/local-single-file-host';
import { SingleFileModeProvider, useSingleFileMode } from '@/lib/single-file-mode';
import { stubApiRoutes } from '../../tests/foundation/api-routes.test-helper';

const SHARED_FILE: FileAccess = {
  kind: 'file',
  workspaceId: 'review-team',
  brainId: '11111111-2222-4333-8444-555555555555',
  documentId: '22222222-2222-4333-8444-555555555555',
  path: storedDocumentPath('trip-notes.md'),
  documentPath: 'trip-notes',
  docExt: '.md',
  principalId: 'principal-guest',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

function configBody(singleFile: boolean): Response {
  return Response.json({ collabUrl: null, previewUrl: null, port: 0, singleFile });
}

function serveConfig(answer: () => Response | Promise<Response>): { readonly asked: () => number } {
  let asked = 0;
  stubApiRoutes({
    '/v1/brains/local/bootstrap': async () => {
      asked += 1;
      return answer();
    },
  });
  return { asked: () => asked };
}

function holdConfig(): { readonly answer: (singleFile: boolean) => void } & ReturnType<
  typeof serveConfig
> {
  const held = Promise.withResolvers<Response>();
  const served = serveConfig(() => held.promise);
  return { ...served, answer: (singleFile) => held.resolve(configBody(singleFile)) };
}

function stubDesktopWindow(windowKind: 'lone-file' | 'main' | 'note'): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { windowKind, config: {} },
  });
}

interface ShownMode {
  readonly singleFile: boolean;
  readonly host: LocalSingleFileHost | null;
}

function renderMode(fileAccess: FileAccess | null = null): {
  readonly first: () => ShownMode | undefined;
  readonly shown: () => ShownMode | undefined;
} {
  const modes: ShownMode[] = [];
  function Mode() {
    const mode = { singleFile: useSingleFileMode(), host: useLocalSingleFileHost() };
    useLayoutEffect(() => {
      modes.push(mode);
    });
    return null;
  }
  render(
    <FileAccessContext value={fileAccess}>
      <SingleFileModeProvider>
        <Mode />
      </SingleFileModeProvider>
    </FileAccessContext>,
  );
  return { first: () => modes[0], shown: () => modes.at(-1) };
}

const WHOLE_BRAIN: ShownMode = { singleFile: false, host: null };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, 'okDesktop');
  switchBrainScope(getBrainScope());
});

describe('in a desktop window', () => {
  test('main knows about an unwritten file until that file is saved', () => {
    const setCloseHeld = vi.fn();
    vi.stubGlobal('okDesktop', { cloud: { setCloseHeld } });
    holdUnwrittenFile('Notes.md');
    emitDocPersisted('Other.md');
    expect(setCloseHeld.mock.calls).toEqual([[true]]);
    emitDocPersisted('Notes.md');
    expect(setCloseHeld.mock.calls).toEqual([[true], [false]]);
  });

  test('a lone-file window shows its one file from the first render, for React and editor readers, without asking the server', () => {
    const config = serveConfig(() => configBody(true));
    stubDesktopWindow('lone-file');

    expect(readLocalSingleFileHost()).toBe('desktop');
    const mode = renderMode();

    expect(mode.first()).toEqual({ singleFile: true, host: 'desktop' });
    expect(mode.shown()).toEqual({ singleFile: true, host: 'desktop' });
    expect(readLocalSingleFileHost()).toBe('desktop');
    expect(config.asked()).toBe(0);
  });

  test.each(['main', 'note'] as const)('a %s window shows its whole brain', (windowKind) => {
    stubDesktopWindow(windowKind);
    setServedSingleFile(true);

    expect(renderMode().shown()).toEqual(WHOLE_BRAIN);
    expect(readLocalSingleFileHost()).toBeNull();
  });
});

describe('in a browser session', () => {
  test('one file is shown, for React and editor readers, once the server says it serves one, not before', async () => {
    const config = holdConfig();

    const mode = renderMode();
    await waitFor(() => expect(config.asked()).toBe(1));
    expect(mode.shown()).toEqual(WHOLE_BRAIN);
    expect(readLocalSingleFileHost()).toBeNull();

    config.answer(true);

    await waitFor(() => expect(mode.shown()).toEqual({ singleFile: true, host: 'browser' }));
    expect(readLocalSingleFileHost()).toBe('browser');
  });

  test('a failed read shows the whole brain, until a later read says the server serves one file', async () => {
    let answers = 0;
    serveConfig(() => {
      answers += 1;
      return answers === 1 ? new Response('down', { status: 500 }) : configBody(true);
    });

    const mode = renderMode();
    expect(await act(() => readSharedApiConfig())).not.toMatchObject({ status: 'ok' });
    expect(answers).toBe(1);
    expect(mode.shown()).toEqual(WHOLE_BRAIN);

    await act(() => fetchApiConfig());

    expect(mode.shown()).toEqual({ singleFile: true, host: 'browser' });
    expect(readLocalSingleFileHost()).toBe('browser');
  });

  test('a server that serves a brain leaves the whole brain shown', async () => {
    serveConfig(() => configBody(false));

    const mode = renderMode();

    expect(await act(() => readSharedApiConfig())).toMatchObject({
      status: 'ok',
      config: { singleFile: false },
    });
    expect(mode.shown()).toEqual(WHOLE_BRAIN);
    expect(readLocalSingleFileHost()).toBeNull();
  });
});

test('a file shared from the Cloud is shown alone, with no local host, and without asking a local server', () => {
  const config = serveConfig(() => configBody(true));

  expect(renderMode(SHARED_FILE).shown()).toEqual({ singleFile: true, host: null });
  expect(readLocalSingleFileHost()).toBeNull();
  expect(config.asked()).toBe(0);
});
