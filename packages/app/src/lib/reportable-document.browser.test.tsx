import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, assert, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { enterCloudWebPage } from '@/test-utils/cloud-reporter.test-helper';
import { isCloudHost, publicApiBrainId, setBrowserBrainId } from './brain-capabilities';
import { enterBrain, switchBrainScope } from './brain-scope';
import { getReportableDocument, useShowReportableDocument } from './reportable-document';

function openDocument(documentId: string) {
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, documentId);
  return { document } as unknown as HocuspocusProvider;
}

function Publisher({ provider }: { provider: HocuspocusProvider | null }) {
  useShowReportableDocument(provider);
  return null;
}

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
});

test('a Cloud page offers the open document under the brain that is shown, until it closes or another brain is entered', () => {
  onTestFinished(enterCloudWebPage());
  setBrowserBrainId('brain-first');
  const provider = openDocument('doc-synthetic');
  const view = render(<Publisher provider={provider} />);
  expect(getReportableDocument()).toEqual({ brainId: 'brain-first', documentId: 'doc-synthetic' });

  act(() => setBrowserBrainId('brain-second'));
  expect(getReportableDocument()).toEqual({ brainId: 'brain-second', documentId: 'doc-synthetic' });

  view.rerender(<Publisher provider={null} />);
  expect(getReportableDocument()).toBeNull();
  view.rerender(<Publisher provider={provider} />);
  expect(getReportableDocument()).not.toBeNull();

  act(() => {
    switchBrainScope({ brainPath: null });
    expect(getReportableDocument()).toBeNull();
  });
  expect(getReportableDocument()).toBeNull();
});

test('the desktop app never offers a Cloud brain’s open document', () => {
  Object.defineProperty(window, 'okDesktop', { configurable: true, writable: true, value: {} });
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  const server = parseCloudServer('https://cloud.example');
  const brainId = parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
  assert(server && brainId, 'the synthetic names are valid');
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'account-synthetic' },
      workspaceId: 'workspace-synthetic',
      brainId,
    },
    name: 'Notes',
  });
  render(<Publisher provider={openDocument('doc-synthetic')} />);
  expect(publicApiBrainId()).toBe(brainId);
  expect(isCloudHost()).toBe(true);
  expect(getReportableDocument()).toBeNull();
});
